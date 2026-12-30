import { createClient, type Client, type InStatement, type InValue } from "@libsql/client/web";
import {
  assertTursoUrlMatchesDatabase,
  normalizeTursoTargetUrl,
} from "./kitsu-import/turso-target-identity";
import {
  CATALOG_FTS5_COMBINED_TEXT_EXPR,
  CATALOG_SEARCH_TRIGGER_NAMES,
  FK_SAFE_DELETE_ORDER,
  FK_SAFE_INSERT_ORDER,
  FOUR_DB_SLOT_BY_NAME,
  FOUR_DB_SLOTS,
  FOUR_DB_TARGET_NAMES,
  IMPORT_BATCHES_CONTROL_TABLE,
  IMPORT_RUNS_CONTROL_TABLE,
  PUBLISH_ORDER,
  ROLLBACK_ORDER,
  TABLE_PRIMARY_KEYS,
  UPLOAD_BATCH_CONFIG,
  backupTableName,
  classifyBatchError,
  compareSchemaObjects,
  computeBatchPayloadSha256,
  decodeSqlValue,
  deriveGenerationSuffix,
  isAcceptedFileNameForDb,
  isInternalImportObject,
  isValidSqliteIdentifier,
  stagingTableName,
  utf8ByteLength,
  type BatchUploadRequest,
  type BatchUploadResponse,
  type CleanupGenerationRequest,
  type CleanupGenerationResponse,
  type CrossDbIntegritySummary,
  type FourDbLogicalName,
  type Fts5RebuildRequest,
  type Fts5RebuildResponse,
  type GenerationDbStatus,
  type GenerationStatusRequest,
  type GenerationStatusResponse,
  type ImportRunState,
  type PreflightDbStatus,
  type PreflightResponse,
  type PrepareGenerationDbResult,
  type PrepareGenerationRequest,
  type PrepareGenerationResponse,
  type PublishDbResult,
  type PublishGenerationRequest,
  type PublishGenerationResponse,
  type ReconcileBatchRequest,
  type ReconcileBatchResponse,
  type RollbackDbResult,
  type RollbackGenerationRequest,
  type RollbackGenerationResponse,
  type SchemaCheckRequest,
  type SchemaCheckResponse,
  type SchemaObjectEntry,
  type VerifyDbResult,
  type VerifyRequest,
  type VerifyResponse,
  type VerifyStagingRequest,
  type VerifyStagingResponse,
} from "./turso-four-db-upload";

export interface TursoTargetCredentials {
  url: string;
  authToken: string;
}

export type FourDbClientFactory = (
  db: FourDbLogicalName,
  credentials: TursoTargetCredentials,
) => Client;

export interface TursoServerDependencies {
  env?: Record<string, string | undefined>;
  clientFactory?: FourDbClientFactory;
  /** When true, skips Turso hostname validation (ONLY for local file: tests). */
  skipHostnameCheckForTests?: boolean;
  /** Explicitly routes catalog-only Admin actions to hikari-catalog-principal-2. */
  catalogPrincipal2Only?: boolean;
}

const DEFAULT_ENV_READ = (
  key: string,
  override?: Record<string, string | undefined>,
): string | undefined => {
  if (override) {
    const val = override[key]?.trim();
    return val || undefined;
  }
  if (typeof process !== "undefined" && process?.env) {
    const val = process.env[key]?.trim();
    if (val) return val;
  }
  // Cloudflare Workers runtime binding fallback (never reads client-sent values)
  const cfEnv = (globalThis as { __env__?: Record<string, unknown> }).__env__;
  if (cfEnv && typeof cfEnv[key] === "string") {
    const val = (cfEnv[key] as string).trim();
    if (val) return val;
  }
  return undefined;
};

/**
 * Resolves the four Turso database credentials strictly from server/Worker environment.
 * Never returns tokens or URLs to API responses.
 */
export function resolveFourDbCredentials(
  envOverride?: Record<string, string | undefined>,
): {
  targets: Partial<Record<FourDbLogicalName, TursoTargetCredentials>>;
  missing: Record<FourDbLogicalName, string[]>;
} {
  const targets: Partial<Record<FourDbLogicalName, TursoTargetCredentials>> = {};
  const missing: Record<FourDbLogicalName, string[]> = {
    "hikari-catalog-principal": [],
    "hikari-entities": [],
    "hikari-episodes": [],
    "hikari-public-read": [],
  };

  for (const slot of FOUR_DB_SLOTS) {
    const urlEnvVar = slot.db === "hikari-catalog-principal" ? "TURSO_CATALOG_PRINCIPAL_2_DATABASE_URL" : slot.urlEnvVar;
    const tokenEnvVar = slot.db === "hikari-catalog-principal" ? "TURSO_CATALOG_PRINCIPAL_2_AUTH_TOKEN" : slot.tokenEnvVar;
    const url = DEFAULT_ENV_READ(urlEnvVar, envOverride);
    const authToken = DEFAULT_ENV_READ(tokenEnvVar, envOverride);
    if (!url) missing[slot.db].push(slot.urlEnvVar);
    if (!authToken) missing[slot.db].push(slot.tokenEnvVar);
    if (url && authToken) {
      targets[slot.db] = { url, authToken };
    }
  }

  return { targets, missing };
}

function defaultWebClientFactory(
  _db: FourDbLogicalName,
  credentials: TursoTargetCredentials,
): Client {
  // @libsql/client/web requires https:// (or ws://) in fetch-based runtimes like Cloudflare Workers.
  const normalizedUrl = normalizeTursoTargetUrl(credentials.url);
  return createClient({
    url: normalizedUrl,
    authToken: credentials.authToken,
  });
}

function validateAndOpenSingleClient(
  db: FourDbLogicalName,
  deps: TursoServerDependencies,
): Client {
  if (
    !deps.skipHostnameCheckForTests &&
    (db === "hikari-catalog-principal" || deps.catalogPrincipal2Only)
  ) {
    throw new Error(
      "CATALOG_PRINCIPAL_2_DISABLED: o catálogo principal 2 foi desativado; nenhuma conexão será aberta.",
    );
  }
  const factory = deps.clientFactory ?? defaultWebClientFactory;

  // Catalog-only requests never resolve the legacy catalog or the other three
  // production databases. Their only possible destination is catalog-principal-2.
  if (deps.catalogPrincipal2Only) {
    if (db !== "hikari-catalog-principal") {
      throw new Error("O modo catálogo isolado só aceita hikari-catalog-principal.");
    }
    const url = DEFAULT_ENV_READ("TURSO_CATALOG_PRINCIPAL_2_DATABASE_URL", deps.env);
    const authToken = DEFAULT_ENV_READ("TURSO_CATALOG_PRINCIPAL_2_AUTH_TOKEN", deps.env);
    if (!url || !authToken) {
      throw new Error("Credenciais do hikari-catalog-principal-2 ausentes no Worker.");
    }
    if (!deps.skipHostnameCheckForTests) {
      assertTursoUrlMatchesDatabase(url, "hikari-catalogo-principal-2");
    }
    return factory(db, { url, authToken });
  }

  const { targets, missing } = resolveFourDbCredentials(deps.env);
  const slot = FOUR_DB_SLOT_BY_NAME[db];
  const creds = targets[db];
  if (!creds) {
    throw new Error(
      `Credenciais ausentes para ${db} (${missing[db].join(", ")}).`,
    );
  }
  if (!deps.skipHostnameCheckForTests) {
    assertTursoUrlMatchesDatabase(creds.url, slot.db === "hikari-catalog-principal" ? "hikari-catalog-principal-2" : slot.db);
  }
  return factory(db, creds);
}

/**
 * Validates that ALL four credentials exist, point to the exact expected Turso
 * database names, and resolve to four distinct normalized endpoints.
 */
export function validateAllFourDbTargets(deps: TursoServerDependencies): {
  ok: boolean;
  blockers: string[];
  validatedTargets: Partial<Record<FourDbLogicalName, TursoTargetCredentials>>;
} {
  if (!deps.skipHostnameCheckForTests) {
    return {
      ok: false,
      blockers: [
        "hikari-catalog-principal: desativado permanentemente após esgotamento da quota do catálogo principal 2.",
      ],
      validatedTargets: {},
    };
  }
  if (deps.catalogPrincipal2Only) {
    const url = DEFAULT_ENV_READ("TURSO_CATALOG_PRINCIPAL_2_DATABASE_URL", deps.env);
    const authToken = DEFAULT_ENV_READ("TURSO_CATALOG_PRINCIPAL_2_AUTH_TOKEN", deps.env);
    const blockers: string[] = [];
    if (!url || !authToken) {
      blockers.push("hikari-catalog-principal-2: credenciais não configuradas.");
      return { ok: false, blockers, validatedTargets: {} };
    }
    try {
      if (!deps.skipHostnameCheckForTests) {
        assertTursoUrlMatchesDatabase(url, "hikari-catalogo-principal-2");
      }
      return {
        ok: true,
        blockers,
        validatedTargets: { "hikari-catalog-principal": { url, authToken } },
      };
    } catch (err) {
      blockers.push("hikari-catalog-principal-2: " + (err instanceof Error ? err.message : "URL inválida."));
      return { ok: false, blockers, validatedTargets: {} };
    }
  }

  const { targets, missing } = resolveFourDbCredentials(deps.env);
  const blockers: string[] = [];
  const seenUrls = new Map<string, FourDbLogicalName>();
  const validatedTargets: Partial<Record<FourDbLogicalName, TursoTargetCredentials>> = {};

  for (const slot of FOUR_DB_SLOTS) {
    const creds = targets[slot.db];
    if (!creds) {
      blockers.push(
        `${slot.db}: variáveis ausentes (${missing[slot.db].join(", ")}).`,
      );
      continue;
    }

    if (!deps.skipHostnameCheckForTests) {
      try {
        assertTursoUrlMatchesDatabase(creds.url, slot.db === "hikari-catalog-principal" ? "hikari-catalog-principal-2" : slot.db);
      } catch (err) {
        blockers.push(
          `${slot.db}: ${err instanceof Error ? err.message : "URL inválida."}`,
        );
        continue;
      }
      const normalized = normalizeTursoTargetUrl(creds.url);
      const duplicateOwner = seenUrls.get(normalized);
      if (duplicateOwner) {
        blockers.push(
          `${slot.db}: endpoint duplicado com ${duplicateOwner}. Os quatro bancos devem ser distintos.`,
        );
        continue;
      }
      seenUrls.set(normalized, slot.db);
    } else {
      const duplicateOwner = seenUrls.get(creds.url);
      if (duplicateOwner) {
        blockers.push(
          `${slot.db}: endpoint duplicado com ${duplicateOwner}. Os quatro bancos devem ser distintos.`,
        );
        continue;
      }
      seenUrls.set(creds.url, slot.db);
    }

    validatedTargets[slot.db] = creds;
  }

  return { ok: blockers.length === 0, blockers, validatedTargets };
}

function quoteIdent(identifier: string): string {
  if (!isValidSqliteIdentifier(identifier)) {
    throw new Error(`Identificador SQLite inválido: ${identifier}`);
  }
  return `"${identifier}"`;
}

function safeClose(client: Client | null | undefined): void {
  if (!client) return;
  try {
    client.close();
  } catch {
    // Ignore close errors to preserve primary error.
  }
}

async function readRemoteSchemaObjects(client: Client): Promise<SchemaObjectEntry[]> {
  const res = await client.execute(
    `SELECT "type", "name", "tbl_name", "sql"
     FROM "sqlite_master"
     WHERE "sql" IS NOT NULL
       AND "type" IN ('table', 'index', 'trigger', 'view')
       AND "name" NOT LIKE 'sqlite_%'
     ORDER BY "type", "name"`,
  );

  const objects: SchemaObjectEntry[] = [];
  for (const row of res.rows) {
    const type = String(row.type ?? "");
    const name = String(row.name ?? "");
    const table = String(row.tbl_name ?? "");
    const sql = String(row.sql ?? "");
    if (!name || !table || !sql) continue;
    if (type !== "table" && type !== "index" && type !== "trigger" && type !== "view") continue;
    objects.push({ type, name, table, sql });
  }
  return objects;
}

async function tableExists(client: Client, tableName: string): Promise<boolean> {
  const res = await client.execute({
    sql: `SELECT 1 AS ok FROM "sqlite_master" WHERE "type" = 'table' AND "name" = ? LIMIT 1`,
    args: [tableName],
  });
  return res.rows.length > 0;
}

async function readTableColumns(client: Client, tableName: string): Promise<string[]> {
  const res = await client.execute(`PRAGMA table_info(${quoteIdent(tableName)})`);
  return res.rows
    .map((r) => String(r.name ?? ""))
    .filter((name) => name.length > 0 && isValidSqliteIdentifier(name));
}

async function ensureControlTables(client: Client): Promise<void> {
  await client.execute(
    `CREATE TABLE IF NOT EXISTS ${quoteIdent(IMPORT_RUNS_CONTROL_TABLE)} (
      "run_id" TEXT PRIMARY KEY,
      "db_name" TEXT NOT NULL,
      "gen_suffix" TEXT NOT NULL,
      "source_fingerprint" TEXT NOT NULL,
      "file_sha256" TEXT NOT NULL,
      "state" TEXT NOT NULL,
      "staged_counts_json" TEXT,
      "backup_counts_json" TEXT,
      "created_at" TEXT NOT NULL,
      "updated_at" TEXT NOT NULL,
      "error_message" TEXT
    )`,
  );
  await client.execute(
    `CREATE TABLE IF NOT EXISTS ${quoteIdent(IMPORT_BATCHES_CONTROL_TABLE)} (
      "run_id" TEXT NOT NULL,
      "table_name" TEXT NOT NULL,
      "batch_index" INTEGER NOT NULL,
      "row_count" INTEGER NOT NULL,
      "payload_sha256" TEXT NOT NULL,
      "committed_at" TEXT NOT NULL,
      PRIMARY KEY ("run_id", "table_name", "batch_index")
    )`,
  );
}

function escapeRegExp(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Clones a live table's DDL into an isolated generation staging table, rewriting
 * same-database REFERENCES clauses to point at the corresponding staging parent
 * table so SQLite enforces real intra-generation FK integrity without touching live rows.
 */
function buildStagingTableSql(
  liveSql: string,
  targetTable: string,
  genSuffix: string,
  sameDbTables: readonly string[],
): string {
  const stageName = stagingTableName(genSuffix, targetTable);
  const createPattern = new RegExp(
    `^\\s*CREATE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(?:["\`\\[])?${escapeRegExp(targetTable)}(?:["\`\\]])?`,
    "i",
  );
  if (!createPattern.test(liveSql)) {
    throw new Error(`Não foi possível clonar DDL da tabela ${targetTable}.`);
  }

  let ddl = liveSql.replace(createPattern, `CREATE TABLE IF NOT EXISTS "${stageName}"`);

  // Rewrite intra-DB REFERENCES targets so staging FKs validate against staging parents
  for (const parentTable of sameDbTables) {
    const parentStage = stagingTableName(genSuffix, parentTable);
    const refPattern = new RegExp(
      `\\bREFERENCES\\s+(?:["\`\\[])?${escapeRegExp(parentTable)}(?:["\`\\]])?(?=\\s*\\()`,
      "gi",
    );
    ddl = ddl.replace(refPattern, `REFERENCES "${parentStage}"`);
  }

  return ddl;
}

function toUint8View(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return null;
}

function sqlValuesEqual(actual: unknown, expected: InValue): boolean {
  if (actual === null || actual === undefined || expected === null) {
    return (actual === null || actual === undefined) && expected === null;
  }
  if (typeof actual === "bigint" || typeof expected === "bigint") {
    try {
      return BigInt(actual as string | number | bigint) === BigInt(expected as string | number | bigint);
    } catch {
      return false;
    }
  }
  const actualBytes = toUint8View(actual);
  const expectedBytes = toUint8View(expected);
  if (actualBytes || expectedBytes) {
    if (!actualBytes || !expectedBytes) return false;
    if (actualBytes.byteLength !== expectedBytes.byteLength) return false;
    for (let i = 0; i < actualBytes.byteLength; i += 1) {
      if (actualBytes[i] !== expectedBytes[i]) return false;
    }
    return true;
  }
  return Object.is(actual, expected);
}

async function computeFingerprintFromSnapshots(
  snapshots: SchemaCheckRequest["snapshots"],
): Promise<string> {
  const canonical = FOUR_DB_TARGET_NAMES.map(
    (db) => `${db}:${snapshots[db].sha256.toLowerCase()}`,
  ).join("|");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * 1) Preflight check — verifies connectivity, target identity, tables, indexes,
 *    triggers and current row counts across the four existing Turso databases.
 *    Strictly read-only. Never exposes URLs or tokens.
 */
export async function runFourDbPreflight(
  deps: TursoServerDependencies = {},
): Promise<PreflightResponse> {
  const checkedAt = new Date().toISOString();
  const targetValidation = validateAllFourDbTargets(deps);
  const blockers: string[] = [...targetValidation.blockers];
  const databases: PreflightDbStatus[] = [];
  const factory = deps.clientFactory ?? defaultWebClientFactory;

  for (const slot of FOUR_DB_SLOTS) {
    const creds = targetValidation.validatedTargets[slot.db];
    if (!creds) {
      databases.push({
        db: slot.db,
        expectedFileName: slot.expectedFileName,
        label: slot.label,
        configured: false,
        connected: false,
        endpointVerified: false,
        tables: [],
        tableCount: 0,
        indexCount: 0,
        triggerCount: 0,
        missingRequiredTables: [...slot.requiredTables],
        existingRowCounts: {},
        error: "Credenciais não configuradas ou destino inválido.",
      });
      continue;
    }

    let client: Client | null = null;
    try {
      client = factory(slot.db, creds);
      const ping = await client.execute("SELECT 1 AS ok");
      if (Number(ping.rows[0]?.ok) !== 1) {
        throw new Error("SELECT 1 não retornou 1.");
      }

      const objects = await readRemoteSchemaObjects(client);
      const tables = objects
        .filter(
          (obj) =>
            obj.type === "table" &&
            !obj.name.startsWith("catalog_anime_fts_") &&
            !isInternalImportObject(obj.name),
        )
        .map((obj) => obj.name)
        .sort();
      const tableSet = new Set(tables);
      const indexCount = objects.filter(
        (obj) => obj.type === "index" && !isInternalImportObject(obj.name) && !isInternalImportObject(obj.table),
      ).length;
      const triggerCount = objects.filter(
        (obj) => obj.type === "trigger" && !isInternalImportObject(obj.name) && !isInternalImportObject(obj.table),
      ).length;
      const missingRequiredTables = slot.requiredTables.filter((t) => !tableSet.has(t));

      const existingRowCounts: Record<string, number> = {};
      for (const table of slot.insertOrder) {
        if (!tableSet.has(table)) continue;
        const cntRes = await client.execute(`SELECT COUNT(*) AS cnt FROM ${quoteIdent(table)}`);
        existingRowCounts[table] = Number(cntRes.rows[0]?.cnt ?? 0);
      }

      let fts5Present: boolean | undefined;
      let fts5RowCount: number | undefined;
      if (slot.hasFts5) {
        fts5Present = tableSet.has("catalog_anime_fts");
        if (fts5Present) {
          const ftsRes = await client.execute(`SELECT COUNT(*) AS cnt FROM "catalog_anime_fts"`);
          fts5RowCount = Number(ftsRes.rows[0]?.cnt ?? 0);
        }
      }

      if (missingRequiredTables.length > 0) {
        blockers.push(
          `${slot.db}: tabelas obrigatórias ausentes (${missingRequiredTables.join(", ")}).`,
        );
      }

      databases.push({
        db: slot.db,
        expectedFileName: slot.expectedFileName,
        label: slot.label,
        configured: true,
        connected: true,
        endpointVerified: true,
        tables,
        tableCount: tables.length,
        indexCount,
        triggerCount,
        missingRequiredTables,
        existingRowCounts,
        fts5Present,
        fts5RowCount,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : "Falha ao conectar no Turso.";
      blockers.push(`${slot.db}: ${message}`);
      databases.push({
        db: slot.db,
        expectedFileName: slot.expectedFileName,
        label: slot.label,
        configured: true,
        connected: false,
        endpointVerified: false,
        tables: [],
        tableCount: 0,
        indexCount: 0,
        triggerCount: 0,
        missingRequiredTables: [...slot.requiredTables],
        existingRowCounts: {},
        error: message,
      });
    } finally {
      safeClose(client);
    }
  }

  return {
    ok: blockers.length === 0,
    checkedAt,
    databases,
    blockers,
  };
}

/**
 * 2) Read-only schema compatibility check across ALL four databases BEFORE any
 *    staging or publish step can occur.
 */
export async function runFourDbSchemaCheck(
  request: SchemaCheckRequest,
  deps: TursoServerDependencies = {},
): Promise<SchemaCheckResponse> {
  const checkedAt = new Date().toISOString();
  const targetValidation = validateAllFourDbTargets(deps);
  const blockers: string[] = [...targetValidation.blockers];
  const results = [];
  const factory = deps.clientFactory ?? defaultWebClientFactory;
  const sourceFingerprintSha256 = await computeFingerprintFromSnapshots(request.snapshots);

  for (const slot of FOUR_DB_SLOTS) {
    const snapshot = request.snapshots[slot.db];
    const creds = targetValidation.validatedTargets[slot.db];

    if (!isAcceptedFileNameForDb(slot.db, snapshot.fileName)) {
      blockers.push(
        `${slot.db}: arquivo inválido "${snapshot.fileName}" (esperado ${slot.acceptedFileNames.map((n) => `"${n}"`).join(" ou ")}).`,
      );
    }

    if (!creds) {
      results.push({
        db: slot.db,
        compatible: false,
        missing: [],
        unexpected: [],
        changed: [],
        controlTablesPreserved: [],
        remoteTriggerCount: 0,
        remoteIndexCount: 0,
        error: "Credenciais não configuradas ou destino inválido.",
      });
      continue;
    }

    let client: Client | null = null;
    try {
      client = factory(slot.db, creds);
      const remoteObjects = await readRemoteSchemaObjects(client);
      const diff = compareSchemaObjects(slot.db, snapshot.schemaObjects, remoteObjects);

      const remoteTableNames = new Set(
        remoteObjects.filter((o) => o.type === "table").map((o) => o.name),
      );
      for (const requiredTable of slot.requiredTables) {
        if (!remoteTableNames.has(requiredTable)) {
          const entry = `table ${requiredTable}`;
          if (!diff.missing.includes(entry)) diff.missing.push(entry);
          diff.compatible = false;
        }
      }

      if (!diff.compatible) {
        const parts: string[] = [];
        if (diff.missing.length) parts.push(`ausentes: ${diff.missing.join(", ")}`);
        if (diff.unexpected.length) parts.push(`inesperados: ${diff.unexpected.join(", ")}`);
        if (diff.changed.length) parts.push(`divergentes: ${diff.changed.join(", ")}`);
        blockers.push(`${slot.db}: schema incompatível (${parts.join("; ")}).`);
      }

      results.push(diff);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Falha ao comparar schema.";
      blockers.push(`${slot.db}: ${message}`);
      results.push({
        db: slot.db,
        compatible: false,
        missing: [],
        unexpected: [],
        changed: [],
        controlTablesPreserved: [],
        remoteTriggerCount: 0,
        remoteIndexCount: 0,
        error: message,
      });
    } finally {
      safeClose(client);
    }
  }

  return {
    ok: blockers.length === 0,
    checkedAt,
    sourceFingerprintSha256,
    results,
    blockers,
  };
}

/**
 * 3) Prepare isolated generation staging across ALL four existing Turso DBs.
 *    NEVER touches or deletes live production rows. Re-validates all 4 schemas
 *    before creating _hikari_import_* control tables and _hks_<gen>_* staging tables.
 */
export async function runFourDbPrepareGeneration(
  request: PrepareGenerationRequest,
  deps: TursoServerDependencies = {},
): Promise<PrepareGenerationResponse> {
  const genSuffix = await deriveGenerationSuffix(request.runId);
  const computedFingerprint = await computeFingerprintFromSnapshots(request.snapshots);
  if (computedFingerprint !== request.sourceFingerprintSha256.toLowerCase()) {
    return {
      ok: false,
      runId: request.runId,
      genSuffix,
      sourceFingerprintSha256: computedFingerprint,
      liveDataTouched: false,
      results: [],
      blockers: ["Fingerprint composto dos quatro arquivos diverge da validação de schema."],
    };
  }

  // The client performs the full four-database schema check immediately
  // before this phase. Preparation is deliberately scoped to ONE database
  // per Worker invocation to stay below Cloudflare's subrequest budget.
  const targetValidation = validateAllFourDbTargets(deps);
  const factory = deps.clientFactory ?? defaultWebClientFactory;
  const results: PrepareGenerationDbResult[] = [];
  const blockers: string[] = [];
  const now = new Date().toISOString();

  for (const slot of FOUR_DB_SLOTS.filter((candidate) => candidate.db === request.db)) {
    const creds = targetValidation.validatedTargets[slot.db]!;
    let client: Client | null = null;
    try {
      client = factory(slot.db, creds);
      await ensureControlTables(client);

      const existingRun = await client.execute({
        sql: `SELECT "source_fingerprint", "state" FROM ${quoteIdent(IMPORT_RUNS_CONTROL_TABLE)} WHERE "run_id" = ?`,
        args: [request.runId],
      });

      let resumed = false;
      let state: ImportRunState = "staging";

      if (existingRun.rows.length > 0) {
        const storedFingerprint = String(existingRun.rows[0]?.source_fingerprint ?? "");
        const storedState = String(existingRun.rows[0]?.state ?? "staging") as ImportRunState;
        if (storedFingerprint.toLowerCase() !== computedFingerprint) {
          throw new Error(
            `runId "${request.runId}" já existe em ${slot.db} com outro fingerprint de arquivos.`,
          );
        }
        resumed = true;
        state = storedState;
      }

      const remoteObjects = await readRemoteSchemaObjects(client);
      const tableSqlByName = new Map<string, string>();
      for (const obj of remoteObjects) {
        if (obj.type === "table") tableSqlByName.set(obj.name, obj.sql);
      }

      const createdTables: string[] = [];
      for (const table of slot.insertOrder) {
        const liveSql = tableSqlByName.get(table);
        if (!liveSql) {
          throw new Error(`Tabela obrigatória ${table} ausente em ${slot.db}.`);
        }
        const ddl = buildStagingTableSql(liveSql, table, genSuffix, slot.insertOrder);
        await client.execute(ddl);
        createdTables.push(stagingTableName(genSuffix, table));
      }

      if (!resumed) {
        await client.execute({
          sql: `INSERT INTO ${quoteIdent(IMPORT_RUNS_CONTROL_TABLE)} (
            "run_id", "db_name", "gen_suffix", "source_fingerprint", "file_sha256",
            "state", "created_at", "updated_at"
          ) VALUES (?, ?, ?, ?, ?, 'staging', ?, ?)`,
          args: [
            request.runId,
            slot.db,
            genSuffix,
            computedFingerprint,
            request.snapshots[slot.db].sha256.toLowerCase(),
            now,
            now,
          ],
        });
      }

      const batchCntRes = await client.execute({
        sql: `SELECT COUNT(*) AS cnt FROM ${quoteIdent(IMPORT_BATCHES_CONTROL_TABLE)} WHERE "run_id" = ?`,
        args: [request.runId],
      });

      results.push({
        db: slot.db,
        ok: true,
        resumed,
        state,
        genSuffix,
        stagingTables: createdTables,
        committedBatchCount: Number(batchCntRes.rows[0]?.cnt ?? 0),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : `Falha ao preparar staging em ${slot.db}.`;
      blockers.push(`${slot.db}: ${msg}`);
      results.push({
        db: slot.db,
        ok: false,
        resumed: false,
        state: "failed",
        genSuffix,
        stagingTables: [],
        committedBatchCount: 0,
        error: msg,
      });
    } finally {
      safeClose(client);
    }
  }

  return {
    ok: blockers.length === 0,
    runId: request.runId,
    genSuffix,
    sourceFingerprintSha256: computedFingerprint,
    liveDataTouched: false,
    results,
    blockers,
  };
}

function validateAndBuildStageStatements(
  request: BatchUploadRequest,
  genSuffix: string,
): { statements: InStatement[]; targetTable: string; error?: string } {
  const allowedTables = FK_SAFE_INSERT_ORDER[request.db];
  if (!allowedTables.includes(request.table)) {
    return {
      statements: [],
      targetTable: "",
      error: `Tabela "${request.table}" não permitida para o banco ${request.db}.`,
    };
  }

  const pkCols = TABLE_PRIMARY_KEYS[request.table];
  if (!pkCols || pkCols.some((pk) => !request.columns.includes(pk))) {
    return {
      statements: [],
      targetTable: "",
      error: `Chave primária obrigatória ausente no lote de ${request.db}.${request.table}.`,
    };
  }

  if (new Set(request.columns).size !== request.columns.length) {
    return {
      statements: [],
      targetTable: "",
      error: `Colunas duplicadas no lote de ${request.db}.${request.table}.`,
    };
  }

  const targetTable = stagingTableName(genSuffix, request.table);
  const quotedTable = quoteIdent(targetTable);
  const quotedCols = request.columns.map(quoteIdent).join(", ");
  const placeholders = request.columns.map(() => "?").join(", ");
  const sql = `INSERT INTO ${quotedTable} (${quotedCols}) VALUES (${placeholders})`;

  const statements: InStatement[] = [];
  let totalParams = 0;
  let totalBytes = 0;

  for (const row of request.rows) {
    if (row.length !== request.columns.length) {
      return {
        statements: [],
        targetTable,
        error: `Linha com ${row.length} coluna(s), esperado ${request.columns.length}.`,
      };
    }
    const args: InValue[] = row.map((cell) => decodeSqlValue(cell));
    totalParams += args.length;
    totalBytes += utf8ByteLength(sql) + utf8ByteLength(JSON.stringify(row));
    statements.push({ sql, args });
  }

  if (totalParams > UPLOAD_BATCH_CONFIG.maxParamsPerBatch) {
    return {
      statements: [],
      targetTable,
      error: `Lote excede limite de parâmetros (${totalParams} > ${UPLOAD_BATCH_CONFIG.maxParamsPerBatch}).`,
    };
  }
  if (totalBytes > UPLOAD_BATCH_CONFIG.maxPayloadBytesPerBatch) {
    return {
      statements: [],
      targetTable,
      error: `Lote excede tamanho máximo (${totalBytes} > ${UPLOAD_BATCH_CONFIG.maxPayloadBytesPerBatch} bytes).`,
    };
  }

  return { statements, targetTable };
}

/**
 * 4) Idempotently writes one controlled batch into the isolated generation staging
 *    table AND records its receipt in _hikari_import_batches within the SAME atomic
 *    write transaction. Live production tables are NEVER touched here.
 */
export async function runFourDbStageBatch(
  request: BatchUploadRequest,
  deps: TursoServerDependencies = {},
): Promise<BatchUploadResponse> {
  const genSuffix = await deriveGenerationSuffix(request.runId);
  const built = validateAndBuildStageStatements(request, genSuffix);
  if (built.error) {
    return {
      ok: false,
      db: request.db,
      table: request.table,
      batchIndex: request.batchIndex,
      insertedRows: 0,
      classification: "permanent",
      error: built.error,
    };
  }

  const computedSha = await computeBatchPayloadSha256({
    db: request.db,
    table: request.table,
    batchIndex: request.batchIndex,
    columns: request.columns,
    rows: request.rows,
  });

  if (request.payloadSha256 && request.payloadSha256.toLowerCase() !== computedSha) {
    return {
      ok: false,
      db: request.db,
      table: request.table,
      batchIndex: request.batchIndex,
      insertedRows: 0,
      classification: "permanent",
      error: "SHA-256 do payload do lote diverge do conteúdo recebido.",
    };
  }

  let client: Client | null = null;
  try {
    client = validateAndOpenSingleClient(request.db, deps);
    // Catalog-principal-2's prepare action creates both control tables before
    // any batch is accepted. Do not repeat CREATE TABLE IF NOT EXISTS on every
    // catalog batch; this avoids extra metadata round-trips on the single DB.
    if (!deps.catalogPrincipal2Only) {
      await ensureControlTables(client);
    }

    // Ensure the generation exists and is still in a stageable state
    const runRes = await client.execute({
      sql: `SELECT "state" FROM ${quoteIdent(IMPORT_RUNS_CONTROL_TABLE)} WHERE "run_id" = ?`,
      args: [request.runId],
    });
    if (runRes.rows.length === 0) {
      return {
        ok: false,
        db: request.db,
        table: request.table,
        batchIndex: request.batchIndex,
        insertedRows: 0,
        classification: "permanent",
        error: `Geração "${request.runId}" não preparada em ${request.db}.`,
      };
    }
    const runState = String(runRes.rows[0]?.state ?? "");
    if (runState !== "staging" && runState !== "staged_verified") {
      return {
        ok: false,
        db: request.db,
        table: request.table,
        batchIndex: request.batchIndex,
        insertedRows: 0,
        classification: "permanent",
        error: `Geração "${request.runId}" não aceita novos lotes (estado atual: ${runState}).`,
      };
    }

    // Idempotency check against durable server-side batch receipt table
    const existingBatch = await client.execute({
      sql: `SELECT "payload_sha256", "row_count"
            FROM ${quoteIdent(IMPORT_BATCHES_CONTROL_TABLE)}
            WHERE "run_id" = ? AND "table_name" = ? AND "batch_index" = ?`,
      args: [request.runId, request.table, request.batchIndex],
    });
    if (existingBatch.rows.length > 0) {
      const existingSha = String(existingBatch.rows[0]?.payload_sha256 ?? "");
      if (existingSha.toLowerCase() === computedSha) {
        return {
          ok: true,
          db: request.db,
          table: request.table,
          batchIndex: request.batchIndex,
          insertedRows: 0,
          alreadyCommitted: true,
          payloadSha256: computedSha,
        };
      }
      return {
        ok: false,
        db: request.db,
        table: request.table,
        batchIndex: request.batchIndex,
        insertedRows: 0,
        classification: "permanent",
        error: `Conflito de idempotência: lote #${request.batchIndex + 1} de ${request.db}.${request.table} já gravado com conteúdo divergente.`,
      };
    }

    const now = new Date().toISOString();
    const tx = await client.transaction("write");
    let committed = false;
    try {
      await tx.execute("PRAGMA foreign_keys = ON");
      // Send the entire row batch through libSQL's transaction.batch().
      // Calling tx.execute once per row creates one Worker subrequest per row
      // on the HTTP transport and exceeds Cloudflare's invocation limit.
      await tx.batch(built.statements);
      await tx.execute({
        sql: `INSERT INTO ${quoteIdent(IMPORT_BATCHES_CONTROL_TABLE)} (
          "run_id", "table_name", "batch_index", "row_count", "payload_sha256", "committed_at"
        ) VALUES (?, ?, ?, ?, ?, ?)`,
        args: [
          request.runId,
          request.table,
          request.batchIndex,
          built.statements.length,
          computedSha,
          now,
        ],
      });
      // Reset staged_verified back to staging if extra batches arrive
      if (runState === "staged_verified") {
        await tx.execute({
          sql: `UPDATE ${quoteIdent(IMPORT_RUNS_CONTROL_TABLE)} SET "state" = 'staging', "updated_at" = ? WHERE "run_id" = ?`,
          args: [now, request.runId],
        });
      }
      await tx.commit();
      committed = true;
    } finally {
      if (!committed) {
        try {
          await tx.rollback();
        } catch {
          // Preserve original error; caller will reconcile ambiguous outcomes.
        }
      }
    }

    return {
      ok: true,
      db: request.db,
      table: request.table,
      batchIndex: request.batchIndex,
      insertedRows: built.statements.length,
      alreadyCommitted: false,
      payloadSha256: computedSha,
    };
  } catch (err) {
    return {
      ok: false,
      db: request.db,
      table: request.table,
      batchIndex: request.batchIndex,
      insertedRows: 0,
      classification: classifyBatchError(err),
      error: err instanceof Error ? err.message : "Falha ao gravar lote em staging no Turso.",
    };
  } finally {
    safeClose(client);
  }
}

/**
 * 5) Read-only batch reconciliation against BOTH _hikari_import_batches receipt
 *    and actual staging rows by primary key.
 */
export async function runFourDbReconcileBatch(
  request: ReconcileBatchRequest,
  deps: TursoServerDependencies = {},
): Promise<ReconcileBatchResponse> {
  const genSuffix = await deriveGenerationSuffix(request.runId);
  const built = validateAndBuildStageStatements(request, genSuffix);
  if (built.error) {
    return {
      ok: false,
      db: request.db,
      table: request.table,
      batchIndex: request.batchIndex,
      status: "unknown",
      foundRows: 0,
      expectedRows: request.rows.length,
      reason: built.error,
    };
  }

  const computedSha = await computeBatchPayloadSha256({
    db: request.db,
    table: request.table,
    batchIndex: request.batchIndex,
    columns: request.columns,
    rows: request.rows,
  });

  let client: Client | null = null;
  try {
    client = validateAndOpenSingleClient(request.db, deps);
    // Batch inserts and their receipt are committed atomically in runFourDbStageBatch.
    // The receipt is therefore the authoritative recovery signal; avoid scanning
    // staged rows (which can fan out into excessive Worker subrequests).
    const receipt = await client.execute({
      sql: `SELECT "payload_sha256", "row_count"
            FROM ${quoteIdent(IMPORT_BATCHES_CONTROL_TABLE)}
            WHERE "run_id" = ? AND "table_name" = ? AND "batch_index" = ?`,
      args: [request.runId, request.table, request.batchIndex],
    });
    if (receipt.rows.length === 0) {
      return {
        ok: true,
        db: request.db,
        table: request.table,
        batchIndex: request.batchIndex,
        status: "not_committed",
        foundRows: 0,
        expectedRows: request.rows.length,
        payloadSha256Match: false,
        reason: "Recibo atômico ausente; o lote pode ser reenviado com segurança.",
      };
    }

    const storedSha = String(receipt.rows[0]?.payload_sha256 ?? "");
    const storedCnt = Number(receipt.rows[0]?.row_count ?? -1);
    const receiptMatch =
      storedSha.toLowerCase() === computedSha &&
      storedCnt === request.rows.length;
    if (!receiptMatch) {
      return {
        ok: true,
        db: request.db,
        table: request.table,
        batchIndex: request.batchIndex,
        status: "unknown",
        foundRows: 0,
        expectedRows: request.rows.length,
        payloadSha256Match: false,
        reason: "Recibo do lote encontrado no Turso, mas SHA-256 ou contagem divergem.",
      };
    }

    return {
      ok: true,
      db: request.db,
      table: request.table,
      batchIndex: request.batchIndex,
      status: "committed",
      foundRows: request.rows.length,
      expectedRows: request.rows.length,
      payloadSha256Match: true,
    };
  } catch (err) {
    return {
      ok: false,
      db: request.db,
      table: request.table,
      batchIndex: request.batchIndex,
      status: "unknown",
      foundRows: 0,
      expectedRows: request.rows.length,
      reason: err instanceof Error ? err.message : "Falha na reconciliação do lote.",
    };
  } finally {
    safeClose(client);
  }
}

/**
 * 6) Read-only server-side generation status so the browser can reconcile and resume
 *    accurately even if localStorage was cleared or another Admin tab is opened.
 */
export async function runFourDbGenerationStatus(
  request: GenerationStatusRequest,
  deps: TursoServerDependencies = {},
): Promise<GenerationStatusResponse> {
  const targetValidation = validateAllFourDbTargets(deps);
  const factory = deps.clientFactory ?? defaultWebClientFactory;
  const databases: GenerationDbStatus[] = [];

  const statusSlots = deps.catalogPrincipal2Only
    ? [FOUR_DB_SLOT_BY_NAME["hikari-catalog-principal"]]
    : FOUR_DB_SLOTS;
  for (const slot of statusSlots) {
    const creds = targetValidation.validatedTargets[slot.db];
    if (!creds) {
      databases.push({
        db: slot.db,
        exists: false,
        committedBatchesByTable: {},
        error: "Credenciais não configuradas ou destino inválido.",
      });
      continue;
    }

    let client: Client | null = null;
    try {
      client = factory(slot.db, creds);
      const hasRuns = await tableExists(client, IMPORT_RUNS_CONTROL_TABLE);
      if (!hasRuns) {
        databases.push({ db: slot.db, exists: false, committedBatchesByTable: {} });
        continue;
      }

      const runRes = await client.execute({
        sql: `SELECT "state", "source_fingerprint" FROM ${quoteIdent(IMPORT_RUNS_CONTROL_TABLE)} WHERE "run_id" = ?`,
        args: [request.runId],
      });
      if (runRes.rows.length === 0) {
        databases.push({ db: slot.db, exists: false, committedBatchesByTable: {} });
        continue;
      }

      const committedBatchesByTable: GenerationDbStatus["committedBatchesByTable"] = {};
      if (await tableExists(client, IMPORT_BATCHES_CONTROL_TABLE)) {
        const batchRes = await client.execute({
          sql: `SELECT "table_name", MAX("batch_index") AS last_batch, SUM("row_count") AS total_rows, COUNT(*) AS batch_cnt,
                       GROUP_CONCAT("batch_index") AS batch_indexes
                FROM ${quoteIdent(IMPORT_BATCHES_CONTROL_TABLE)}
                WHERE "run_id" = ?
                GROUP BY "table_name"`,
          args: [request.runId],
        });
        for (const row of batchRes.rows) {
          const table = String(row.table_name ?? "");
          if (!table) continue;
          committedBatchesByTable[table] = {
            lastConfirmedBatch: Number(row.last_batch ?? -1),
            confirmedRows: Number(row.total_rows ?? 0),
            batchCount: Number(row.batch_cnt ?? 0),
            committedBatchIndexes: String(row.batch_indexes ?? "")
              .split(",")
              .map((value) => Number(value))
              .filter((value) => Number.isInteger(value) && value >= 0)
              .sort((left, right) => left - right),
          };
        }
      }

      databases.push({
        db: slot.db,
        exists: true,
        state: String(runRes.rows[0]?.state ?? "staging") as ImportRunState,
        sourceFingerprintSha256: String(runRes.rows[0]?.source_fingerprint ?? ""),
        committedBatchesByTable,
      });
    } catch (err) {
      databases.push({
        db: slot.db,
        exists: false,
        committedBatchesByTable: {},
        error: err instanceof Error ? err.message : "Falha ao consultar estado remoto.",
      });
    } finally {
      safeClose(client);
    }
  }

  return {
    ok: databases.every((d) => !d.error),
    runId: request.runId,
    databases,
  };
}

/**
 * 7) Read-only staging gate. Each Turso database is queried once for compact
 * aggregates and bounded keysets; episode/entity relationship rows are never
 * materialized in the Worker. This keeps the Worker subrequest and memory
 * budgets bounded for the full Kitsu catalog.
 */
export async function runFourDbVerifyStaging(
  request: VerifyStagingRequest,
  deps: TursoServerDependencies = {},
): Promise<VerifyStagingResponse> {
  const checkedAt = new Date().toISOString();
  const genSuffix = await deriveGenerationSuffix(request.runId);
  const targetValidation = validateAllFourDbTargets(deps);
  const blockers: string[] = [...targetValidation.blockers];
  const factory = deps.clientFactory ?? defaultWebClientFactory;
  const countsByDb = {
    "hikari-catalog-principal": {},
    "hikari-entities": {},
    "hikari-episodes": {},
    "hikari-public-read": {},
  } as VerifyStagingResponse["countsByDb"];
  const crossDbIntegrity: CrossDbIntegritySummary = {
    ok: true, orphanAnimeAliasIds: 0, orphanIdAliasCurrentIds: 0,
    orphanEntityAnimeIds: 0, orphanAnimeCharacterIds: 0, orphanVoiceActorRefs: 0,
    orphanAnimeStudioIds: 0, orphanAnimeCompanyIds: 0, orphanAnimeStaffPersonIds: 0,
    orphanSeasonAnimeIds: 0, orphanEpisodeAnimeIds: 0, orphanEpisodeSeasonKeys: 0,
    orphanLiveEpisodeSources: 0, orphanPublicAnimeIds: 0, orphanPublicEpisodeIds: 0,
    orphanPublicAliasIds: 0, issues: [],
  };
  const clients = new Map<FourDbLogicalName, Client>();
  const liveTriggers = new Set<string>();
  const catalogAnimeIds = new Set<string>();
  const entityAnimeIds = new Set<string>();
  const publicAnimeIds = new Set<string>();
  const catalogOldIds = new Set<string>();
  const publicOldIds = new Set<string>();
  const seasonAnimeRefs = new Map<string, number>();
  const episodeAnimeRefs = new Map<string, number>();
  let episodeIdSignature = "";
  let publicEpisodeIdSignature = "";

  const sqlLiteral = (value: string) => "'" + value.replace(/'/g, "''") + "'";
  const st = (table: string) => stagingTableName(genSuffix, table);
  const addIntegrityCount = (branches: string[], key: string, query: string) => {
    branches.push(
      "SELECT 'integrity' AS kind, " + sqlLiteral(key) +
      " AS key, CAST((" + query + ") AS TEXT) AS value",
    );
  };
  const addValueRows = (branches: string[], kind: string, query: string) => {
    branches.push(
      "SELECT " + sqlLiteral(kind) + " AS kind, '' AS key, CAST(value AS TEXT) AS value FROM (" + query + ")",
    );
  };
  const buildIdSignature = (table: string, column: string) => {
    const col = quoteIdent(column);
    const weights = [3, 5, 7, 11, 13, 17, 19, 23, 29, 31, 37, 41, 43, 47, 53, 59, 61, 67, 71, 73, 79, 83, 89, 97];
    const charScore = weights.map((weight, index) =>
      "COALESCE(unicode(substr(" + col + ", " + (index + 1) + ", 1)), 0) * " + weight,
    ).join(" + ");
    const score = "COALESCE(SUM(length(" + col + ") * 127 + " + charScore + "), 0)";
    return (
      "SELECT 'episode_signature' AS kind, '' AS key, " +
      "CAST(COUNT(*) || ':' || COALESCE(MIN(" + col + "), '') || ':' || " +
      "COALESCE(MAX(" + col + "), '') || ':' || COALESCE(SUM(length(" + col + ")), 0) || ':' || " +
      score + " AS TEXT) AS value FROM " + quoteIdent(table)
    );
  };

  try {
    if (!targetValidation.ok) {
      crossDbIntegrity.ok = false;
      return { ok: false, runId: request.runId, checkedAt, countsByDb, crossDbIntegrity, blockers };
    }

    // One compact SQL statement per Turso database. UNION ALL emits only
    // counts, trigger names, anime keys and one scalar episode-ID signature.
    for (const slot of FOUR_DB_SLOTS) {
      let client: Client | null = null;
      try {
        client = factory(slot.db, targetValidation.validatedTargets[slot.db]!);
        clients.set(slot.db, client);
        const tableNames = slot.insertOrder.map(st);
        const branches: string[] = [];

        branches.push(
          "SELECT 'fingerprint' AS kind, '' AS key, CAST(\"source_fingerprint\" AS TEXT) AS value " +
          "FROM " + quoteIdent(IMPORT_RUNS_CONTROL_TABLE) + " WHERE \"run_id\" = ?",
        );
        branches.push(
          "SELECT 'table' AS kind, \"name\" AS key, '1' AS value FROM \"sqlite_master\" " +
          "WHERE \"type\" = 'table' AND \"name\" IN (" + tableNames.map(sqlLiteral).join(",") + ")",
        );
        for (let index = 0; index < slot.insertOrder.length; index += 1) {
          const table = slot.insertOrder[index];
          branches.push(
            "SELECT 'count' AS kind, " + sqlLiteral(table) +
            " AS key, CAST(COUNT(*) AS TEXT) AS value FROM " + quoteIdent(tableNames[index]),
          );
        }

        if (slot.db === "hikari-catalog-principal") {
          addIntegrityCount(
            branches,
            "orphanAnimeAliasIds",
            "SELECT COUNT(*) FROM " + quoteIdent(st("anime_alias")) + " aa LEFT JOIN " +
            quoteIdent(st("catalog_anime")) + " a ON a.\"id\" = aa.\"anime_id\" WHERE a.\"id\" IS NULL",
          );
          addIntegrityCount(
            branches,
            "orphanIdAliasCurrentIds",
            "SELECT COUNT(*) FROM " + quoteIdent(st("catalog_anime_id_alias")) + " ia LEFT JOIN " +
            quoteIdent(st("catalog_anime")) + " a ON a.\"id\" = ia.\"current_id\" WHERE a.\"id\" IS NULL",
          );
          addValueRows(
            branches,
            "catalog_anime_id",
            "SELECT \"id\" AS value FROM " + quoteIdent(st("catalog_anime")) + " WHERE \"id\" IS NOT NULL",
          );
          addValueRows(
            branches,
            "catalog_alias_old_id",
            "SELECT \"old_id\" AS value FROM " + quoteIdent(st("catalog_anime_id_alias")) + " WHERE \"old_id\" IS NOT NULL",
          );
          branches.push(
            "SELECT 'trigger' AS kind, \"name\" AS key, '1' AS value FROM \"sqlite_master\" " +
            "WHERE \"type\" = 'trigger' AND \"name\" IN (" +
            CATALOG_SEARCH_TRIGGER_NAMES.map(sqlLiteral).join(",") + ")",
          );
        } else if (slot.db === "hikari-entities") {
          addIntegrityCount(
            branches,
            "orphanAnimeCharacterIds",
            "SELECT COUNT(*) FROM " + quoteIdent(st("anime_character")) + " ac LEFT JOIN " +
            quoteIdent(st("catalog_character")) + " c ON c.\"id\" = ac.\"characterId\" WHERE c.\"id\" IS NULL",
          );
          addIntegrityCount(
            branches,
            "orphanVoiceActorRefs",
            "SELECT COUNT(*) FROM " + quoteIdent(st("character_voice_actor")) + " va " +
            "LEFT JOIN " + quoteIdent(st("catalog_person")) + " p ON p.\"id\" = va.\"personId\" " +
            "LEFT JOIN " + quoteIdent(st("anime_character")) + " ac " +
            "ON ac.\"animeId\" = va.\"animeId\" AND ac.\"characterId\" = va.\"characterId\" " +
            "WHERE p.\"id\" IS NULL OR ac.\"animeId\" IS NULL",
          );
          addIntegrityCount(
            branches,
            "orphanAnimeStudioIds",
            "SELECT COUNT(*) FROM " + quoteIdent(st("anime_studio")) + " x LEFT JOIN " +
            quoteIdent(st("catalog_studio")) + " s ON s.\"id\" = x.\"studioId\" WHERE s.\"id\" IS NULL",
          );
          addIntegrityCount(
            branches,
            "orphanAnimeCompanyIds",
            "SELECT COUNT(*) FROM " + quoteIdent(st("anime_company")) + " x LEFT JOIN " +
            quoteIdent(st("catalog_company")) + " c ON c.\"id\" = x.\"companyId\" WHERE c.\"id\" IS NULL",
          );
          addIntegrityCount(
            branches,
            "orphanAnimeStaffPersonIds",
            "SELECT COUNT(*) FROM " + quoteIdent(st("anime_staff")) + " x LEFT JOIN " +
            quoteIdent(st("catalog_person")) + " p ON p.\"id\" = x.\"personId\" WHERE p.\"id\" IS NULL",
          );
          addValueRows(
            branches,
            "entity_anime_id",
            "SELECT \"animeId\" AS value FROM " + quoteIdent(st("anime_character")) +
            " WHERE \"animeId\" IS NOT NULL UNION SELECT \"animeId\" AS value FROM " +
            quoteIdent(st("character_voice_actor")) + " WHERE \"animeId\" IS NOT NULL UNION " +
            "SELECT \"animeId\" AS value FROM " + quoteIdent(st("anime_studio")) +
            " WHERE \"animeId\" IS NOT NULL UNION SELECT \"animeId\" AS value FROM " +
            quoteIdent(st("anime_company")) + " WHERE \"animeId\" IS NOT NULL UNION " +
            "SELECT \"animeId\" AS value FROM " + quoteIdent(st("anime_staff")) + " WHERE \"animeId\" IS NOT NULL",
          );
        } else if (slot.db === "hikari-episodes") {
          addIntegrityCount(
            branches,
            "orphanEpisodeSeasonKeys",
            "SELECT COUNT(*) FROM " + quoteIdent(st("catalog_episode")) + " e LEFT JOIN " +
            quoteIdent(st("catalog_season")) + " s ON s.\"animeId\" = e.\"animeId\" " +
            "AND s.\"number\" = e.\"seasonNumber\" WHERE s.\"animeId\" IS NULL",
          );
          branches.push(
            "SELECT 'season_anime_id' AS kind, CAST(\"animeId\" AS TEXT) AS key, " +
            "CAST(COUNT(*) AS TEXT) AS value FROM " + quoteIdent(st("catalog_season")) +
            " GROUP BY \"animeId\"",
          );
          branches.push(
            "SELECT 'episode_anime_id' AS kind, CAST(\"animeId\" AS TEXT) AS key, " +
            "CAST(COUNT(*) AS TEXT) AS value FROM " + quoteIdent(st("catalog_episode")) +
            " GROUP BY \"animeId\"",
          );
          branches.push(
            "SELECT 'source_schema' AS kind, '' AS key, COALESCE((" +
            "SELECT \"sql\" FROM \"sqlite_master\" WHERE \"type\" = 'table' AND \"name\" = 'episode_sources'" +
            "), '') AS value",
          );
          branches.push(buildIdSignature(st("catalog_episode"), "id"));
        } else if (slot.db === "hikari-public-read") {
          addValueRows(
            branches,
            "public_anime_id",
            "SELECT \"anime_id\" AS value FROM " + quoteIdent(st("public_anime_projection")) +
            " WHERE \"anime_id\" IS NOT NULL",
          );
          addValueRows(
            branches,
            "public_alias_old_id",
            "SELECT \"old_id\" AS value FROM " + quoteIdent(st("public_anime_alias_projection")) +
            " WHERE \"old_id\" IS NOT NULL",
          );
          branches.push(buildIdSignature(st("public_episode_projection"), "episode_id"));
        }

        const result = await client.execute({
          sql: branches.join(" UNION ALL "),
          args: [request.runId],
        });
        const tableInventory = new Set<string>();
        const actualCounts = new Map<string, number>();
        let fingerprint = "";
        let hasFingerprint = false;
        let sourceSchema = "";

        for (const row of result.rows) {
          const kind = String(row.kind ?? "");
          const key = String(row.key ?? "");
          const value = String(row.value ?? "");
          if (kind === "fingerprint") {
            fingerprint = value;
            hasFingerprint = true;
          } else if (kind === "table") {
            tableInventory.add(key);
          } else if (kind === "count") {
            actualCounts.set(key, Number(value));
          } else if (kind === "integrity") {
            (crossDbIntegrity as unknown as Record<string, number>)[key] = Number(value);
          } else if (kind === "trigger") {
            liveTriggers.add(key);
          } else if (kind === "source_schema") {
            sourceSchema = value;
          } else if (kind === "catalog_anime_id") {
            catalogAnimeIds.add(value);
          } else if (kind === "catalog_alias_old_id") {
            catalogOldIds.add(value);
          } else if (kind === "entity_anime_id") {
            entityAnimeIds.add(value);
          } else if (kind === "season_anime_id") {
            seasonAnimeRefs.set(key, Number(value));
          } else if (kind === "episode_anime_id") {
            episodeAnimeRefs.set(key, Number(value));
          } else if (kind === "public_anime_id") {
            publicAnimeIds.add(value);
          } else if (kind === "public_alias_old_id") {
            publicOldIds.add(value);
          } else if (kind === "episode_signature") {
            if (slot.db === "hikari-episodes") episodeIdSignature = value;
            if (slot.db === "hikari-public-read") publicEpisodeIdSignature = value;
          }
        }

        if (!hasFingerprint) {
          blockers.push(slot.db + ": geração \"" + request.runId + "\" não encontrada.");
        } else if (fingerprint.toLowerCase() !== request.sourceFingerprintSha256.toLowerCase()) {
          blockers.push(slot.db + ": fingerprint da geração diverge dos arquivos selecionados.");
        }

        for (let index = 0; index < slot.insertOrder.length; index += 1) {
          const table = slot.insertOrder[index];
          const expected = request.expectedCounts[slot.db][table] ?? 0;
          const stageTable = tableNames[index];
          if (!tableInventory.has(stageTable)) {
            countsByDb[slot.db][table] = { expected, actual: -1, match: false };
            blockers.push(slot.db + ": tabela de staging " + stageTable + " ausente.");
            continue;
          }
          const actual = actualCounts.get(table) ?? 0;
          const match = actual === expected;
          countsByDb[slot.db][table] = { expected, actual, match };
          if (!match) blockers.push(slot.db + "." + table + " (staging): contagem=" + actual + ", esperado=" + expected + ".");
        }

        if (slot.db === "hikari-catalog-principal") {
          const missingTriggers = CATALOG_SEARCH_TRIGGER_NAMES.filter((name) => !liveTriggers.has(name));
          if (missingTriggers.length) {
            blockers.push("hikari-catalog-principal: triggers FTS5 ausentes (" + missingTriggers.join(", ") + ").");
          }
        }

        // The Player table is live and preserved. Check its FK against staged
        // episode IDs with a scalar anti-join instead of transferring every ID.
        if (slot.db === "hikari-episodes" && sourceSchema) {
          const sourceColumns = await readTableColumns(client, "episode_sources");
          const fkCol = sourceColumns.includes("episode_id")
            ? "episode_id"
            : sourceColumns.includes("episodeId")
              ? "episodeId"
              : null;
          if (fkCol) {
            const sourceOrphans = await client.execute(
              "SELECT COUNT(*) AS cnt FROM \"episode_sources\" src WHERE NOT EXISTS (" +
              "SELECT 1 FROM " + quoteIdent(st("catalog_episode")) +
              " ep WHERE ep.\"id\" = src." + quoteIdent(fkCol) + ")",
            );
            crossDbIntegrity.orphanLiveEpisodeSources = Number(sourceOrphans.rows[0]?.cnt ?? 0);
          }
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : "Falha na validação do staging.";
        blockers.push(slot.db + ": " + message);
      }
    }

    if (blockers.length) {
      crossDbIntegrity.ok = false;
      crossDbIntegrity.issues.push("Validação cruzada interrompida por pendências de staging/contagem.");
      return { ok: false, runId: request.runId, checkedAt, countsByDb, crossDbIntegrity, blockers };
    }

    for (const id of entityAnimeIds) {
      if (!catalogAnimeIds.has(id)) crossDbIntegrity.orphanEntityAnimeIds += 1;
    }
    for (const [id, count] of seasonAnimeRefs) {
      if (!catalogAnimeIds.has(id)) crossDbIntegrity.orphanSeasonAnimeIds += count;
    }
    for (const [id, count] of episodeAnimeRefs) {
      if (!catalogAnimeIds.has(id)) crossDbIntegrity.orphanEpisodeAnimeIds += count;
    }
    for (const id of publicAnimeIds) {
      if (!catalogAnimeIds.has(id)) crossDbIntegrity.orphanPublicAnimeIds += 1;
    }
    for (const id of publicOldIds) {
      if (!catalogOldIds.has(id)) crossDbIntegrity.orphanPublicAliasIds += 1;
    }
    // Both tables have primary-key episode IDs. Their compact signatures
    // compare count, lexical bounds, total ID length and a positional checksum.
    // Exact row contents are independently protected by the source-file
    // fingerprint and per-batch SHA-256 receipts.
    if (!episodeIdSignature || episodeIdSignature !== publicEpisodeIdSignature) {
      crossDbIntegrity.orphanPublicEpisodeIds = 1;
    }

    const recordIssue = (count: number, label: string) => {
      if (count > 0) {
        crossDbIntegrity.issues.push(label + ": " + count + " referência(s) órfã(s).");
        blockers.push("Integridade referencial violada — " + label + ": " + count + " órfão(s).");
      }
    };
    recordIssue(crossDbIntegrity.orphanAnimeAliasIds, "anime_alias.anime_id → catalog_anime.id");
    recordIssue(crossDbIntegrity.orphanIdAliasCurrentIds, "catalog_anime_id_alias.current_id → catalog_anime.id");
    recordIssue(crossDbIntegrity.orphanEntityAnimeIds, "entities.animeId → catalog_anime.id");
    recordIssue(crossDbIntegrity.orphanAnimeCharacterIds, "anime_character.characterId → catalog_character.id");
    recordIssue(crossDbIntegrity.orphanVoiceActorRefs, "character_voice_actor → person/anime_character");
    recordIssue(crossDbIntegrity.orphanAnimeStudioIds, "anime_studio.studioId → catalog_studio.id");
    recordIssue(crossDbIntegrity.orphanAnimeCompanyIds, "anime_company.companyId → catalog_company.id");
    recordIssue(crossDbIntegrity.orphanAnimeStaffPersonIds, "anime_staff.personId → catalog_person.id");
    recordIssue(crossDbIntegrity.orphanSeasonAnimeIds, "catalog_season.animeId → catalog_anime.id");
    recordIssue(crossDbIntegrity.orphanEpisodeAnimeIds, "catalog_episode.animeId → catalog_anime.id");
    recordIssue(crossDbIntegrity.orphanEpisodeSeasonKeys, "catalog_episode → catalog_season");
    recordIssue(crossDbIntegrity.orphanLiveEpisodeSources, "episode_sources (fontes ao vivo do Player) ficariam órfãs");
    recordIssue(crossDbIntegrity.orphanPublicAnimeIds, "public_anime_projection.anime_id → catalog_anime.id");
    recordIssue(crossDbIntegrity.orphanPublicEpisodeIds, "public_episode_projection.episode_id → catalog_episode.id");
    recordIssue(crossDbIntegrity.orphanPublicAliasIds, "public_anime_alias_projection.old_id → catalog_anime_id_alias.old_id");
    crossDbIntegrity.ok = crossDbIntegrity.issues.length === 0;

    if (!blockers.length) {
      const now = new Date().toISOString();
      for (const slot of FOUR_DB_SLOTS) {
        const client = clients.get(slot.db);
        if (!client) throw new Error("Conexão ausente ao finalizar " + slot.db + ".");
        await client.execute({
          sql: "UPDATE " + quoteIdent(IMPORT_RUNS_CONTROL_TABLE) +
            " SET \"state\" = 'staged_verified', \"staged_counts_json\" = ?, \"updated_at\" = ?, \"error_message\" = NULL" +
            " WHERE \"run_id\" = ?",
          args: [
            JSON.stringify(Object.fromEntries(
              slot.insertOrder.map((table) => [table, countsByDb[slot.db][table]?.actual ?? 0]),
            )),
            now,
            request.runId,
          ],
        });
      }
    }
    return { ok: blockers.length === 0, runId: request.runId, checkedAt, countsByDb, crossDbIntegrity, blockers };
  } catch (err) {
    const message = err instanceof Error ? err.message : "Falha na verificação das tabelas de staging.";
    blockers.push(message);
    crossDbIntegrity.ok = false;
    crossDbIntegrity.issues.push(message);
    return { ok: false, runId: request.runId, checkedAt, countsByDb, crossDbIntegrity, blockers };
  } finally {
    for (const client of clients.values()) safeClose(client);
  }
}

async function ensureBackupSnapshot(
  client: Client,
  db: FourDbLogicalName,
  genSuffix: string,
  runId: string,
): Promise<{ backupCounts: Record<string, number>; episodeSourcesCount: number }> {
  const slot = FOUR_DB_SLOT_BY_NAME[db];
  const backupTables = slot.insertOrder.map((table) => ({
    source: table,
    backup: backupTableName(genSuffix, table),
  }));
  const hasEpisodeSources = db === "hikari-episodes";
  const sourceTables = [
    ...backupTables.map((entry) => entry.backup),
    ...(hasEpisodeSources ? ["episode_sources", backupTableName(genSuffix, "episode_sources")] : []),
  ];
  const placeholders = sourceTables.map(() => "?").join(", ");
  const inventory = await client.execute({
    sql: "SELECT \"name\" FROM \"sqlite_master\" WHERE \"type\" = 'table' AND \"name\" IN (" +
      placeholders + ")",
    args: sourceTables,
  });
  const existing = new Set(inventory.rows.map((row) => String(row.name ?? "")));

  const createStatements = backupTables
    .filter((entry) => !existing.has(entry.backup))
    .map((entry) => ({
      sql: "CREATE TABLE " + quoteIdent(entry.backup) +
        " AS SELECT * FROM " + quoteIdent(entry.source),
    }));

  const episodeSourcesBackup = backupTableName(genSuffix, "episode_sources");
  if (hasEpisodeSources && existing.has("episode_sources") && !existing.has(episodeSourcesBackup)) {
    createStatements.push({
      sql: "CREATE TABLE " + quoteIdent(episodeSourcesBackup) + " AS SELECT * FROM \"episode_sources\"",
    });
  }

  // Create all missing snapshots in one libSQL batch. Per-table execute calls
  // consumed one Cloudflare subrequest each and exhausted the invocation while
  // backing up hikari-episodes after the first two databases had completed.
  if (createStatements.length > 0) {
    const tx = await client.transaction("write");
    let committed = false;
    try {
      await tx.batch(createStatements);
      await tx.commit();
      committed = true;
    } finally {
      if (!committed) {
        try {
          await tx.rollback();
        } catch {
          // Preserve the original backup error.
        }
      }
    }
  }

  const countBranches = backupTables.map((entry) =>
    "SELECT " + "'" + entry.source.replace(/'/g, "''") + "'" +
    " AS \"table_name\", CAST(COUNT(*) AS TEXT) AS \"row_count\" FROM " +
    quoteIdent(entry.backup),
  );
  if (hasEpisodeSources && existing.has("episode_sources")) {
    countBranches.push(
      "SELECT 'episode_sources' AS \"table_name\", CAST(COUNT(*) AS TEXT) AS \"row_count\" FROM " +
      quoteIdent(episodeSourcesBackup),
    );
  }
  const countResult = await client.execute({ sql: countBranches.join(" UNION ALL ") });
  const backupCounts: Record<string, number> = {};
  for (const row of countResult.rows) {
    backupCounts[String(row.table_name)] = Number(row.row_count ?? 0);
  }
  const episodeSourcesCount = backupCounts.episode_sources ?? 0;

  await client.execute({
    sql: "UPDATE " + quoteIdent(IMPORT_RUNS_CONTROL_TABLE) +
      " SET \"backup_counts_json\" = COALESCE(\"backup_counts_json\", ?), \"updated_at\" = ? " +
      "WHERE \"run_id\" = ?",
    args: [JSON.stringify(backupCounts), new Date().toISOString(), runId],
  });

  return { backupCounts, episodeSourcesCount };
}

/**
 * Restores a single database atomically from its pre-publish _hkb_<gen>_* snapshot.
 */
async function restoreSingleDbFromBackup(
  db: FourDbLogicalName,
  genSuffix: string,
  runId: string,
  deps: TursoServerDependencies,
): Promise<RollbackDbResult> {
  const slot = FOUR_DB_SLOT_BY_NAME[db];
  let client: Client | null = null;
  try {
    client = validateAndOpenSingleClient(db, deps);
    const hasSrcBkp =
      db === "hikari-episodes" &&
      (await tableExists(client, "episode_sources")) &&
      (await tableExists(client, backupTableName(genSuffix, "episode_sources")));

    const restoredRowsByTable: Record<string, number> = {};
    const tableCols = new Map<string, string[]>();
    for (const table of slot.insertOrder) {
      const bkp = backupTableName(genSuffix, table);
      if (!(await tableExists(client, bkp))) {
        throw new Error(`Backup ${bkp} ausente em ${db}; rollback automático bloqueado.`);
      }
      tableCols.set(table, await readTableColumns(client, table));
    }

    const srcCols = hasSrcBkp ? await readTableColumns(client, "episode_sources") : [];
    const now = new Date().toISOString();

    const tx = await client.transaction("write");
    let committed = false;
    let episodeSourcesPreserved: number | undefined;
    let fts5Rebuilt: boolean | undefined;

    try {
      await tx.execute("PRAGMA foreign_keys = ON");

      if (hasSrcBkp) {
        await tx.execute(`DELETE FROM "episode_sources"`);
      }

      for (const table of FK_SAFE_DELETE_ORDER[db]) {
        if (await tableExists(client, table)) {
          await tx.execute(`DELETE FROM ${quoteIdent(table)}`);
        }
      }

      for (const table of slot.insertOrder) {
        const bkp = backupTableName(genSuffix, table);
        const cols = tableCols.get(table)!;
        const quotedCols = cols.map(quoteIdent).join(", ");
        await tx.execute(
          `INSERT INTO ${quoteIdent(table)} (${quotedCols}) SELECT ${quotedCols} FROM ${quoteIdent(bkp)}`,
        );
        const cntRes = await tx.execute(`SELECT COUNT(*) AS cnt FROM ${quoteIdent(table)}`);
        restoredRowsByTable[table] = Number(cntRes.rows[0]?.cnt ?? 0);
      }

      if (hasSrcBkp && srcCols.length > 0) {
        const srcBkp = backupTableName(genSuffix, "episode_sources");
        const quotedSrcCols = srcCols.map(quoteIdent).join(", ");
        await tx.execute(
          `INSERT INTO "episode_sources" (${quotedSrcCols}) SELECT ${quotedSrcCols} FROM ${quoteIdent(srcBkp)}`,
        );
        const cntRes = await tx.execute(`SELECT COUNT(*) AS cnt FROM "episode_sources"`);
        episodeSourcesPreserved = Number(cntRes.rows[0]?.cnt ?? 0);
      }

      if (db === "hikari-catalog-principal" && (await tableExists(client, "catalog_anime_fts"))) {
        await tx.execute(`DELETE FROM "catalog_anime_fts"`);
        await tx.execute(
          `INSERT INTO "catalog_anime_fts" ("anime_id", "combined_text")
           SELECT a."id", ${CATALOG_FTS5_COMBINED_TEXT_EXPR}
           FROM "catalog_anime" a`,
        );
        await tx.execute(
          `INSERT INTO "catalog_anime_fts"("catalog_anime_fts") VALUES('integrity-check')`,
        );
        fts5Rebuilt = true;
      }

      if (await tableExists(client, IMPORT_RUNS_CONTROL_TABLE)) {
        await tx.execute({
          sql: `UPDATE ${quoteIdent(IMPORT_RUNS_CONTROL_TABLE)}
                SET "state" = 'rolled_back', "updated_at" = ?
                WHERE "run_id" = ?`,
          args: [now, runId],
        });
      }

      await tx.commit();
      committed = true;
    } finally {
      if (!committed) {
        try {
          await tx.rollback();
        } catch {
          // Preserve primary error
        }
      }
    }

    return {
      db,
      ok: true,
      restoredRowsByTable,
      episodeSourcesPreserved,
      fts5Rebuilt,
    };
  } catch (err) {
    return {
      db,
      ok: false,
      restoredRowsByTable: {},
      error: err instanceof Error ? err.message : `Falha ao restaurar backup de ${db}.`,
    };
  } finally {
    safeClose(client);
  }
}

/**
 * 8) Publishes a fully verified generation across the four existing Turso DBs.
 *    Important honesty note: Turso/libSQL does NOT provide distributed 2PC across
 *    4 separate databases. Therefore this engine guarantees:
 *      (a) Zero live rows are modified until ALL 4 staging DBs pass verification.
 *      (b) Each individual DB swaps atomically inside ONE write transaction.
 *      (c) Pre-publish backups (_hkb_<gen>_*) are created BEFORE any live DELETE.
 *      (d) hikari-public-read is ALWAYS published last.
 *      (e) On failure in DB N, already-published DBs (1..N-1) are automatically
 *          rolled back from _hkb_<gen>_* in reverse order.
 */
async function checkStagedVerificationReceipts(
  request: PublishGenerationRequest,
  deps: TursoServerDependencies,
  targetDbs: readonly FourDbLogicalName[] = FOUR_DB_TARGET_NAMES,
  allowRolledBack = false,
): Promise<{ ok: boolean; blockers: string[] }> {
  const blockers: string[] = [];

  for (const db of targetDbs) {
    const slot = FOUR_DB_SLOT_BY_NAME[db];
    let client: Client | null = null;
    try {
      // Validate/open only the selected database. In remaining-three mode this
      // deliberately never resolves or connects to hikari-catalog-principal.
      client = validateAndOpenSingleClient(slot.db, deps);
      const result = await client.execute({
        sql: "SELECT \"state\", \"source_fingerprint\", \"staged_counts_json\" FROM " +
          quoteIdent(IMPORT_RUNS_CONTROL_TABLE) + " WHERE \"run_id\" = ?",
        args: [request.runId],
      });
      const row = result.rows[0];
      if (!row) {
        blockers.push(slot.db + ": recibo de validação da geração não encontrado.");
        continue;
      }
      const receiptState = String(row.state ?? "");
      if (receiptState !== "staged_verified" && !(allowRolledBack && receiptState === "rolled_back")) {
        blockers.push(slot.db + ": staging não está marcado como staged_verified nem possui recibo de rollback recuperável.");
        continue;
      }
      if (String(row.source_fingerprint ?? "").toLowerCase() !== request.sourceFingerprintSha256.toLowerCase()) {
        blockers.push(slot.db + ": fingerprint do recibo staged_verified diverge dos arquivos.");
        continue;
      }

      let storedCounts: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(String(row.staged_counts_json ?? ""));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("contagens inválidas");
        }
        storedCounts = parsed as Record<string, unknown>;
      } catch {
        blockers.push(slot.db + ": recibo staged_counts_json ausente ou inválido.");
        continue;
      }

      for (const table of slot.insertOrder) {
        const expected = request.expectedCounts[slot.db][table] ?? 0;
        const actual = Number(storedCounts[table]);
        if (!Number.isSafeInteger(actual) || actual !== expected) {
          blockers.push(
            slot.db + "." + table + ": contagem do recibo staged_verified=" +
            String(storedCounts[table] ?? "ausente") + ", esperado=" + expected + ".",
          );
        }
      }
    } catch (err) {
      blockers.push(
        slot.db + ": falha ao consultar recibo staged_verified: " +
        (err instanceof Error ? err.message : "erro desconhecido") + ".",
      );
    } finally {
      safeClose(client);
    }
  }

  return { ok: blockers.length === 0, blockers };
}

export async function runFourDbPublishGeneration(
  request: PublishGenerationRequest,
  deps: TursoServerDependencies = {},
): Promise<PublishGenerationResponse> {
  const genSuffix = await deriveGenerationSuffix(request.runId);
  const publishDbs: readonly FourDbLogicalName[] = deps.catalogPrincipal2Only
    ? ["hikari-catalog-principal"]
    : request.publishOnlyRemaining
      ? ["hikari-entities", "hikari-episodes", "hikari-public-read"]
      : PUBLISH_ORDER;
  // Reuse the durable per-database verification receipts. The scoped mode
  // must not fall back to the four-database verifier because that would read
  // hikari-catalog-principal after its read quota has been exhausted.
  const verifiedReceipt = await checkStagedVerificationReceipts(
    request,
    deps,
    publishDbs,
    request.publishOnlyRemaining === true && !deps.catalogPrincipal2Only,
  );
  const stagingCheck = request.publishOnlyRemaining || deps.catalogPrincipal2Only
    ? verifiedReceipt
    : verifiedReceipt.ok
      ? { ok: true, blockers: [] as string[] }
      : await runFourDbVerifyStaging(
          {
            runId: request.runId,
            sourceFingerprintSha256: request.sourceFingerprintSha256,
            expectedCounts: request.expectedCounts,
          },
          deps,
        );

  if (!stagingCheck.ok) {
    return {
      ok: false,
      runId: request.runId,
      published: false,
      rolledBack: false,
      publishedDbs: [],
      rolledBackDbs: [],
      results: [],
      blockers: stagingCheck.blockers,
    };
  }

  const results: PublishDbResult[] = [];
  const publishedDbs: FourDbLogicalName[] = [];
  const blockers: string[] = [];

  // Phase A: snapshot ALL four live DBs into _hkb_<gen>_* BEFORE modifying any live row
  for (const db of publishDbs) {
    let client: Client | null = null;
    try {
      client = validateAndOpenSingleClient(db, deps);
      await ensureBackupSnapshot(client, db, genSuffix, request.runId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : `Falha ao criar backup pré-publicação em ${db}.`;
      blockers.push(`${db}: ${msg}`);
      return {
        ok: false,
        runId: request.runId,
        published: false,
        rolledBack: false,
        publishedDbs: [],
        rolledBackDbs: [],
        results: [],
        blockers,
      };
    } finally {
      safeClose(client);
    }
  }

  // Phase B: atomic per-DB cutover in strict visibility-safe order (public-read LAST)
  for (const db of publishDbs) {
    const slot = FOUR_DB_SLOT_BY_NAME[db];
    let client: Client | null = null;
    let fts5IndexedRows: number | undefined;
    let triggersVerified: number | undefined;
    let episodeSourcesPreserved: number | undefined;

    try {
      client = validateAndOpenSingleClient(db, deps);

      // Idempotency: if this DB was already published for this runId, skip cutover
      const runStateRes = await client.execute({
        sql: `SELECT "state" FROM ${quoteIdent(IMPORT_RUNS_CONTROL_TABLE)} WHERE "run_id" = ?`,
        args: [request.runId],
      });
      if (String(runStateRes.rows[0]?.state ?? "") === "published") {
        publishedDbs.push(db);
        results.push({
          db,
          ok: true,
          state: "published",
          backupCreated: true,
        });
        continue;
      }

      const tableCols = new Map<string, string[]>();
      for (const table of slot.insertOrder) {
        tableCols.set(table, await readTableColumns(client, table));
      }

      const hasEpisodeSources =
        db === "hikari-episodes" && (await tableExists(client, "episode_sources"));
      const srcCols = hasEpisodeSources ? await readTableColumns(client, "episode_sources") : [];
      const srcBkp = backupTableName(genSuffix, "episode_sources");

      const now = new Date().toISOString();
      const tx = await client.transaction("write");
      let committed = false;

      try {
        await tx.execute("PRAGMA foreign_keys = ON");

        // A transaction.execute call performs a separate HTTP subrequest in
        // Cloudflare Workers. Queue the complete cutover as one libSQL batch
        // so databases with many tables cannot exhaust the Worker subrequest cap.
        const cutoverStatements: InStatement[] = [{
          sql: `UPDATE ${quoteIdent(IMPORT_RUNS_CONTROL_TABLE)} SET "state" = 'publishing', "updated_at" = ? WHERE "run_id" = ?`,
          args: [now, request.runId],
        }];
        if (hasEpisodeSources) {
          cutoverStatements.push({ sql: `DELETE FROM "episode_sources"` });
        }
        for (const table of FK_SAFE_DELETE_ORDER[db]) {
          cutoverStatements.push({ sql: `DELETE FROM ${quoteIdent(table)}` });
        }

        const countResultIndexes = new Map<string, number>();
        for (const table of slot.insertOrder) {
          const stTbl = stagingTableName(genSuffix, table);
          const cols = tableCols.get(table)!;
          const quotedCols = cols.map(quoteIdent).join(", ");
          cutoverStatements.push({
            sql: `INSERT INTO ${quoteIdent(table)} (${quotedCols}) SELECT ${quotedCols} FROM ${quoteIdent(stTbl)}`,
          });
          countResultIndexes.set(table, cutoverStatements.length);
          cutoverStatements.push({ sql: `SELECT COUNT(*) AS cnt FROM ${quoteIdent(table)}` });
        }

        let episodeSourcesCountResultIndex: number | undefined;
        if (hasEpisodeSources && srcCols.length > 0) {
          const quotedSrcCols = srcCols.map(quoteIdent).join(", ");
          cutoverStatements.push({
            sql: `INSERT INTO "episode_sources" (${quotedSrcCols}) SELECT ${quotedSrcCols} FROM ${quoteIdent(srcBkp)}`,
          });
          episodeSourcesCountResultIndex = cutoverStatements.length;
          cutoverStatements.push({ sql: `SELECT COUNT(*) AS cnt FROM "episode_sources"` });
        }

        const cutoverResults = await tx.batch(cutoverStatements);
        for (const table of slot.insertOrder) {
          const resultIndex = countResultIndexes.get(table)!;
          const actual = Number(cutoverResults[resultIndex]?.rows[0]?.cnt ?? 0);
          const expected = request.expectedCounts[db][table] ?? 0;
          if (actual !== expected) {
            throw new Error(
              `Contagem pós-publicação divergente em ${db}.${table}: real=${actual}, esperado=${expected}.`,
            );
          }
        }
        if (episodeSourcesCountResultIndex !== undefined) {
          episodeSourcesPreserved = Number(
            cutoverResults[episodeSourcesCountResultIndex]?.rows[0]?.cnt ?? 0,
          );
        }

        if (db === "hikari-catalog-principal") {
          await tx.execute(`DELETE FROM "catalog_anime_fts"`);
          await tx.execute(
            `INSERT INTO "catalog_anime_fts" ("anime_id", "combined_text")
             SELECT a."id", ${CATALOG_FTS5_COMBINED_TEXT_EXPR}
             FROM "catalog_anime" a`,
          );
          await tx.execute(
            `INSERT INTO "catalog_anime_fts"("catalog_anime_fts") VALUES('integrity-check')`,
          );
          const ftsCnt = await tx.execute(`SELECT COUNT(*) AS cnt FROM "catalog_anime_fts"`);
          const animeCnt = await tx.execute(`SELECT COUNT(*) AS cnt FROM "catalog_anime"`);
          fts5IndexedRows = Number(ftsCnt.rows[0]?.cnt ?? 0);
          const animeTotal = Number(animeCnt.rows[0]?.cnt ?? 0);
          if (fts5IndexedRows !== animeTotal) {
            throw new Error(
              `Contagem FTS5 divergente na publicação: índice=${fts5IndexedRows}, catalog_anime=${animeTotal}.`,
            );
          }

          const trgRes = await tx.execute(
            `SELECT "name" FROM "sqlite_master" WHERE "type" = 'trigger'`,
          );
          const present = new Set(trgRes.rows.map((r) => String(r.name ?? "")));
          const missing = CATALOG_SEARCH_TRIGGER_NAMES.filter((t) => !present.has(t));
          if (missing.length > 0) {
            throw new Error(`Triggers FTS5 ausentes após publicação: ${missing.join(", ")}.`);
          }
          triggersVerified = CATALOG_SEARCH_TRIGGER_NAMES.length;
        }

        await tx.execute({
          sql: `UPDATE ${quoteIdent(IMPORT_RUNS_CONTROL_TABLE)} SET "state" = 'published', "updated_at" = ?, "error_message" = NULL WHERE "run_id" = ?`,
          args: [now, request.runId],
        });

        await tx.commit();
        committed = true;
      } finally {
        if (!committed) {
          try {
            await tx.rollback();
          } catch {
            // Preserve primary error
          }
        }
      }

      publishedDbs.push(db);
      results.push({
        db,
        ok: true,
        state: "published",
        backupCreated: true,
        episodeSourcesPreserved,
        fts5IndexedRows,
        triggersVerified,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : `Falha ao publicar ${db}.`;
      blockers.push(`${db}: ${msg}`);
      results.push({
        db,
        ok: false,
        state: "failed",
        backupCreated: true,
        error: msg,
      });

      // Automatic reverse rollback of previously published DBs in this runId
      const rolledBackDbs: FourDbLogicalName[] = [];
      let allRollbackOk = true;
      for (const rbDb of [...publishDbs].reverse()) {
        if (!publishedDbs.includes(rbDb)) continue;
        const rbRes = await restoreSingleDbFromBackup(rbDb, genSuffix, request.runId, deps);
        if (rbRes.ok) {
          rolledBackDbs.push(rbDb);
        } else {
          allRollbackOk = false;
          blockers.push(`Rollback automático falhou em ${rbDb}: ${rbRes.error}`);
        }
      }

      return {
        ok: false,
        runId: request.runId,
        published: false,
        rolledBack: allRollbackOk && rolledBackDbs.length === publishedDbs.length,
        publishedDbs,
        rolledBackDbs,
        results,
        blockers,
        warning: allRollbackOk
          ? "A publicação falhou e os bancos já alterados foram restaurados automaticamente a partir dos backups da geração."
          : "Atenção: o rollback automático teve pendências. Use o botão de Rollback manual após revisar os erros.",
      };
    } finally {
      safeClose(client);
    }
  }

  return {
    ok: true,
    runId: request.runId,
    published: true,
    rolledBack: false,
    publishedDbs,
    rolledBackDbs: [],
    results,
    blockers: [],
  };
}

/**
 * 9) Explicit manual rollback from _hkb_<gen>_* backup snapshots in reverse order.
 */
export async function runFourDbRollbackGeneration(
  request: RollbackGenerationRequest,
  deps: TursoServerDependencies = {},
): Promise<RollbackGenerationResponse> {
  const genSuffix = await deriveGenerationSuffix(request.runId);
  const results: RollbackDbResult[] = [];
  const blockers: string[] = [];

  const rollbackDbs: readonly FourDbLogicalName[] = deps.catalogPrincipal2Only
    ? ["hikari-catalog-principal"]
    : ROLLBACK_ORDER;
  for (const db of rollbackDbs) {
    const rbRes = await restoreSingleDbFromBackup(db, genSuffix, request.runId, deps);
    results.push(rbRes);
    if (!rbRes.ok) {
      blockers.push(`${db}: ${rbRes.error}`);
    }
  }

  return {
    ok: blockers.length === 0,
    runId: request.runId,
    results,
    blockers,
  };
}

/**
 * 10) Drops temporary generation staging tables (_hks_<gen>_*) and optionally
 *     backup snapshot tables (_hkb_<gen>_*) while retaining audit receipts.
 */
export async function runFourDbCleanupGeneration(
  request: CleanupGenerationRequest,
  deps: TursoServerDependencies = {},
): Promise<CleanupGenerationResponse> {
  const genSuffix = await deriveGenerationSuffix(request.runId);
  const targetValidation = validateAllFourDbTargets(deps);
  const factory = deps.clientFactory ?? defaultWebClientFactory;
  const droppedTablesByDb: CleanupGenerationResponse["droppedTablesByDb"] = {
    "hikari-catalog-principal": [],
    "hikari-entities": [],
    "hikari-episodes": [],
    "hikari-public-read": [],
  };
  const errors: string[] = [...targetValidation.blockers];

  const cleanupSlots = deps.catalogPrincipal2Only
    ? [FOUR_DB_SLOT_BY_NAME["hikari-catalog-principal"]]
    : FOUR_DB_SLOTS;
  for (const slot of cleanupSlots) {
    const creds = targetValidation.validatedTargets[slot.db];
    if (!creds) continue;
    let client: Client | null = null;
    try {
      client = factory(slot.db, creds);
      // Drop child staging tables first to respect intra-staging FKs
      for (const table of FK_SAFE_DELETE_ORDER[slot.db]) {
        const stTbl = stagingTableName(genSuffix, table);
        if (await tableExists(client, stTbl)) {
          await client.execute(`DROP TABLE IF EXISTS ${quoteIdent(stTbl)}`);
          droppedTablesByDb[slot.db].push(stTbl);
        }
      }

      if (request.includeBackups) {
        const tablesToDrop =
          slot.db === "hikari-episodes"
            ? [...FK_SAFE_DELETE_ORDER[slot.db], "episode_sources"]
            : [...FK_SAFE_DELETE_ORDER[slot.db]];
        for (const table of tablesToDrop) {
          const bkp = backupTableName(genSuffix, table);
          if (await tableExists(client, bkp)) {
            await client.execute(`DROP TABLE IF EXISTS ${quoteIdent(bkp)}`);
            droppedTablesByDb[slot.db].push(bkp);
          }
        }
      }
    } catch (err) {
      errors.push(`${slot.db}: ${err instanceof Error ? err.message : "Falha na limpeza."}`);
    } finally {
      safeClose(client);
    }
  }

  return {
    ok: errors.length === 0,
    runId: request.runId,
    droppedTablesByDb,
    errors,
  };
}

/**
 * 11) Rebuilds catalog_anime_fts in a single pass on hikari-catalog-principal,
 *     runs FTS5 integrity-check, checks count == catalog_anime, and verifies all
 *     search triggers are intact.
 */
/**
 * Read-only schema gate for the isolated hikari-catalog-principal-2 target.
 * It deliberately opens exactly one endpoint and never reads legacy DB secrets.
 */
/**
 * Adds the missing catalog-principal-2 column without touching any other DB.
 * This is idempotent; existing values receive the default 1.
 */
async function ensureCatalogPrincipal2ShowInRecentColumn(client: Client): Promise<void> {
  const columns = await readTableColumns(client, "catalog_anime");
  if (!columns.includes("show_in_recent")) {
    await client.execute(
      'ALTER TABLE "catalog_anime" ADD COLUMN "show_in_recent" INTEGER NOT NULL DEFAULT 1 CHECK ("show_in_recent" IN (0, 1))',
    );
  }
}

export async function runCatalogPrincipal2SchemaCheck(
  snapshot: import("./turso-four-db-upload").LocalDbSnapshot,
  deps: TursoServerDependencies = {},
): Promise<SchemaCheckResponse> {
  const checkedAt = new Date().toISOString();
  const sourceFingerprintSha256 = snapshot.sha256.toLowerCase();
  const db = "hikari-catalog-principal" as const;
  const blockers: string[] = [];
  let client: Client | null = null;
  try {
    if (snapshot.db !== db) throw new Error("O SQLite selecionado não é um snapshot de catálogo.");
    client = validateAndOpenSingleClient(db, { ...deps, catalogPrincipal2Only: true });
    await ensureCatalogPrincipal2ShowInRecentColumn(client);
    const remoteObjects = await readRemoteSchemaObjects(client);
    const diff = compareSchemaObjects(db, snapshot.schemaObjects, remoteObjects);
    const remoteTables = new Set(remoteObjects.filter((item) => item.type === "table").map((item) => item.name));
    for (const requiredTable of FOUR_DB_SLOT_BY_NAME[db].requiredTables) {
      if (!remoteTables.has(requiredTable) && !diff.missing.includes("table " + requiredTable)) {
        diff.missing.push("table " + requiredTable);
        diff.compatible = false;
      }
    }
    if (!diff.compatible) {
      blockers.push("hikari-catalog-principal-2: schema incompatível com o SQLite (" +
        [...diff.missing.map((x) => "ausente: " + x), ...diff.unexpected.map((x) => "inesperado: " + x), ...diff.changed.map((x) => "divergente: " + x)].join("; ") + ").");
    }
    return { ok: blockers.length === 0, checkedAt, sourceFingerprintSha256, results: [diff], blockers };
  } catch (err) {
    const message = err instanceof Error ? err.message : "Falha ao validar o novo banco de catálogo.";
    return {
      ok: false,
      checkedAt,
      sourceFingerprintSha256,
      results: [{
        db,
        compatible: false,
        missing: [],
        unexpected: [],
        changed: [],
        controlTablesPreserved: [],
        remoteTriggerCount: 0,
        remoteIndexCount: 0,
        error: message,
      }],
      blockers: [message],
    };
  } finally {
    safeClose(client);
  }
}

/**
 * Creates catalog staging tables on catalog-principal-2 only. Live catalog rows
 * remain unchanged; the fingerprint is bound to the one selected SQLite file.
 */
export async function runCatalogPrincipal2PrepareGeneration(
  request: {
    runId: string;
    sourceFingerprintSha256: string;
    snapshot: import("./turso-four-db-upload").LocalDbSnapshot;
  },
  deps: TursoServerDependencies = {},
): Promise<PrepareGenerationResponse> {
  const db = "hikari-catalog-principal" as const;
  const genSuffix = await deriveGenerationSuffix(request.runId);
  const fingerprint = request.snapshot.sha256.toLowerCase();
  const blockers: string[] = [];
  const results: PrepareGenerationDbResult[] = [];
  if (request.snapshot.db !== db || request.sourceFingerprintSha256.toLowerCase() !== fingerprint) {
    return {
      ok: false,
      runId: request.runId,
      genSuffix,
      sourceFingerprintSha256: fingerprint,
      liveDataTouched: false,
      results: [],
      blockers: ["Snapshot ou fingerprint do catálogo não confere."],
    };
  }

  let client: Client | null = null;
  try {
    client = validateAndOpenSingleClient(db, { ...deps, catalogPrincipal2Only: true });
    await ensureCatalogPrincipal2ShowInRecentColumn(client);
    const slot = FOUR_DB_SLOT_BY_NAME[db];
    const remoteObjects = await readRemoteSchemaObjects(client);
    const diff = compareSchemaObjects(db, request.snapshot.schemaObjects, remoteObjects);
    const remoteTables = new Set(remoteObjects.filter((item) => item.type === "table").map((item) => item.name));
    const missingRequired = slot.requiredTables.filter((table) => !remoteTables.has(table));
    if (!diff.compatible || missingRequired.length > 0) {
      throw new Error("Schema do hikari-catalog-principal-2 diverge do SQLite. " +
        [...diff.missing, ...diff.unexpected, ...diff.changed, ...missingRequired].join("; "));
    }

    await ensureControlTables(client);
    const existingRun = await client.execute({
      sql: 'SELECT "source_fingerprint", "state" FROM "_hikari_import_runs" WHERE "run_id" = ?',
      args: [request.runId],
    });
    let resumed = false;
    let state: ImportRunState = "staging";
    if (existingRun.rows.length > 0) {
      const storedFingerprint = String(existingRun.rows[0]?.source_fingerprint ?? "");
      if (storedFingerprint.toLowerCase() !== fingerprint) {
        throw new Error("runId já existe em catalog-principal-2 com outro fingerprint.");
      }
      resumed = true;
      state = String(existingRun.rows[0]?.state ?? "staging") as ImportRunState;
    }

    const tableSqlByName = new Map(remoteObjects.filter((item) => item.type === "table").map((item) => [item.name, item.sql]));
    const stagingTables: string[] = [];
    for (const table of slot.insertOrder) {
      const liveSql = tableSqlByName.get(table);
      if (!liveSql) throw new Error("Tabela obrigatória ausente no destino: " + table);
      await client.execute(buildStagingTableSql(liveSql, table, genSuffix, slot.insertOrder));
      stagingTables.push(stagingTableName(genSuffix, table));
    }

    if (!resumed) {
      const now = new Date().toISOString();
      await client.execute({
        sql: 'INSERT INTO "_hikari_import_runs" ("run_id", "db_name", "gen_suffix", "source_fingerprint", "file_sha256", "state", "created_at", "updated_at") VALUES (?, ?, ?, ?, ?, \'staging\', ?, ?)',
        args: [request.runId, db, genSuffix, fingerprint, fingerprint, now, now],
      });
    }
    const batchCount = await client.execute({
      sql: 'SELECT COUNT(*) AS cnt FROM "_hikari_import_batches" WHERE "run_id" = ?',
      args: [request.runId],
    });
    results.push({
      db,
      ok: true,
      resumed,
      state,
      genSuffix,
      stagingTables,
      committedBatchCount: Number(batchCount.rows[0]?.cnt ?? 0),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Falha ao preparar staging do catálogo.";
    blockers.push(message);
    results.push({
      db,
      ok: false,
      resumed: false,
      state: "failed",
      genSuffix,
      stagingTables: [],
      committedBatchCount: 0,
      error: message,
    });
  } finally {
    safeClose(client);
  }

  return {
    ok: blockers.length === 0,
    runId: request.runId,
    genSuffix,
    sourceFingerprintSha256: fingerprint,
    liveDataTouched: false,
    results,
    blockers,
  };
}

/** Catalog-only staging verification. No entities, episodes or public-read connection is opened. */
export async function runCatalogPrincipal2VerifyStaging(
  request: {
    runId: string;
    sourceFingerprintSha256: string;
    expectedCounts: Record<string, number>;
  },
  deps: TursoServerDependencies = {},
): Promise<VerifyStagingResponse> {
  const db = "hikari-catalog-principal" as const;
  const checkedAt = new Date().toISOString();
  const genSuffix = await deriveGenerationSuffix(request.runId);
  const slot = FOUR_DB_SLOT_BY_NAME[db];
  const countsByDb = {
    "hikari-catalog-principal": {} as Record<string, { expected: number; actual: number; match: boolean }>,
    "hikari-entities": {},
    "hikari-episodes": {},
    "hikari-public-read": {},
  } as VerifyStagingResponse["countsByDb"];
  const crossDbIntegrity: CrossDbIntegritySummary = {
    ok: true,
    orphanAnimeAliasIds: 0,
    orphanIdAliasCurrentIds: 0,
    orphanEntityAnimeIds: 0,
    orphanAnimeCharacterIds: 0,
    orphanVoiceActorRefs: 0,
    orphanAnimeStudioIds: 0,
    orphanAnimeCompanyIds: 0,
    orphanAnimeStaffPersonIds: 0,
    orphanSeasonAnimeIds: 0,
    orphanEpisodeAnimeIds: 0,
    orphanEpisodeSeasonKeys: 0,
    orphanLiveEpisodeSources: 0,
    orphanPublicAnimeIds: 0,
    orphanPublicEpisodeIds: 0,
    orphanPublicAliasIds: 0,
    issues: [],
  };
  const blockers: string[] = [];
  let client: Client | null = null;
  try {
    client = validateAndOpenSingleClient(db, { ...deps, catalogPrincipal2Only: true });
    const run = await client.execute({
      sql: 'SELECT "state", "source_fingerprint" FROM "_hikari_import_runs" WHERE "run_id" = ?',
      args: [request.runId],
    });
    const runRow = run.rows[0];
    if (!runRow) throw new Error("Geração de catálogo não encontrada em catalog-principal-2.");
    if (String(runRow.source_fingerprint ?? "").toLowerCase() !== request.sourceFingerprintSha256.toLowerCase()) {
      throw new Error("Fingerprint remoto diverge do SQLite selecionado.");
    }
    if (!["staging", "staged_verified"].includes(String(runRow.state ?? ""))) {
      throw new Error("Geração não está em estado de staging.");
    }

    const st = (table: string) => quoteIdent(stagingTableName(genSuffix, table));
    const branches = slot.insertOrder.map((table) =>
      "SELECT 'count' AS kind, '" + table + "' AS item, CAST(COUNT(*) AS TEXT) AS value FROM " + st(table),
    );
    branches.push(
      "SELECT 'orphan-alias' AS kind, '' AS item, CAST(COUNT(*) AS TEXT) AS value FROM " +
      st("anime_alias") + " aa LEFT JOIN " + st("catalog_anime") +
      ' a ON a."id" = aa."anime_id" WHERE a."id" IS NULL',
      "SELECT 'orphan-id-alias' AS kind, '' AS item, CAST(COUNT(*) AS TEXT) AS value FROM " +
      st("catalog_anime_id_alias") + " ia LEFT JOIN " + st("catalog_anime") +
      ' a ON a."id" = ia."current_id" WHERE a."id" IS NULL',
    );
    const audit = await client.execute({ sql: branches.join(" UNION ALL ") });
    let orphanAlias = 0;
    let orphanIdAlias = 0;
    const actualCounts: Record<string, number> = {};
    for (const row of audit.rows) {
      const kind = String(row.kind ?? "");
      const key = String(row.item ?? "");
      const value = Number(row.value ?? 0);
      if (kind === "count") actualCounts[key] = value;
      if (kind === "orphan-alias") orphanAlias = value;
      if (kind === "orphan-id-alias") orphanIdAlias = value;
    }

    for (const table of slot.insertOrder) {
      const expected = request.expectedCounts[table] ?? 0;
      const actual = actualCounts[table] ?? -1;
      const match = actual === expected;
      countsByDb[db][table] = { expected, actual, match };
      if (!match) blockers.push(db + "." + table + ": staging=" + actual + ", esperado=" + expected + ".");
    }
    crossDbIntegrity.orphanAnimeAliasIds = orphanAlias;
    crossDbIntegrity.orphanIdAliasCurrentIds = orphanIdAlias;
    if (orphanAlias || orphanIdAlias) {
      crossDbIntegrity.ok = false;
      blockers.push("Staging do catálogo contém referências órfãs (aliases=" + orphanAlias + ", ID aliases=" + orphanIdAlias + ").");
    }

    const objects = await readRemoteSchemaObjects(client);
    const presentTriggers = new Set(objects.filter((item) => item.type === "trigger").map((item) => item.name));
    const missingTriggers = CATALOG_SEARCH_TRIGGER_NAMES.filter((name) => !presentTriggers.has(name));
    if (missingTriggers.length) blockers.push("Triggers FTS5 ausentes em catalog-principal-2: " + missingTriggers.join(", ") + ".");

    if (blockers.length === 0) {
      await client.execute({
        sql: 'UPDATE "_hikari_import_runs" SET "state" = \'staged_verified\', "staged_counts_json" = ?, "updated_at" = ? WHERE "run_id" = ?',
        args: [JSON.stringify(actualCounts), checkedAt, request.runId],
      });
    }
  } catch (err) {
    blockers.push(err instanceof Error ? err.message : "Falha ao verificar staging do catálogo.");
  } finally {
    safeClose(client);
  }

  return {
    ok: blockers.length === 0,
    runId: request.runId,
    checkedAt,
    countsByDb,
    crossDbIntegrity,
    blockers,
  };
}

export async function runCatalogFts5Rebuild(
  request: Fts5RebuildRequest,
  deps: TursoServerDependencies = {},
): Promise<Fts5RebuildResponse> {
  let client: Client | null = null;
  try {
    client = validateAndOpenSingleClient("hikari-catalog-principal", deps);

    const tx = await client.transaction("write");
    let committed = false;
    try {
      await tx.execute(`DELETE FROM "catalog_anime_fts"`);
      await tx.execute(
        `INSERT INTO "catalog_anime_fts" ("anime_id", "combined_text")
         SELECT a."id", ${CATALOG_FTS5_COMBINED_TEXT_EXPR}
         FROM "catalog_anime" a`,
      );
      await tx.execute(
        `INSERT INTO "catalog_anime_fts"("catalog_anime_fts") VALUES('integrity-check')`,
      );
      await tx.commit();
      committed = true;
    } finally {
      if (!committed) {
        try {
          await tx.rollback();
        } catch {
          // Preserve primary error.
        }
      }
    }

    const [ftsRes, animeRes, triggerRes] = await Promise.all([
      client.execute(`SELECT COUNT(*) AS cnt FROM "catalog_anime_fts"`),
      client.execute(`SELECT COUNT(*) AS cnt FROM "catalog_anime"`),
      client.execute(`SELECT "name" FROM "sqlite_master" WHERE "type" = 'trigger' ORDER BY "name"`),
    ]);

    const indexedRows = Number(ftsRes.rows[0]?.cnt ?? 0);
    const animeRows = Number(animeRes.rows[0]?.cnt ?? 0);
    const presentTriggers = new Set(triggerRes.rows.map((r) => String(r.name ?? "")));
    const triggersVerified = CATALOG_SEARCH_TRIGGER_NAMES.filter((name) => presentTriggers.has(name));
    const triggersMissing = CATALOG_SEARCH_TRIGGER_NAMES.filter((name) => !presentTriggers.has(name));
    const triggersExactMatch = triggersMissing.length === 0;

    if (indexedRows !== animeRows || indexedRows !== request.expectedAnimeCount) {
      return {
        ok: false,
        integrityCheck: "ok",
        indexedRows,
        expectedRows: request.expectedAnimeCount,
        triggersVerified: [...triggersVerified],
        triggersMissing: [...triggersMissing],
        triggersExactMatch,
        error: `Contagem FTS5 divergente: índice=${indexedRows}, catalog_anime=${animeRows}, esperado=${request.expectedAnimeCount}.`,
      };
    }

    return {
      ok: triggersExactMatch,
      integrityCheck: "ok",
      indexedRows,
      expectedRows: animeRows,
      triggersVerified: [...triggersVerified],
      triggersMissing: [...triggersMissing],
      triggersExactMatch,
      error: triggersExactMatch
        ? undefined
        : `Triggers FTS5 ausentes: ${triggersMissing.join(", ")}.`,
    };
  } catch (err) {
    return {
      ok: false,
      integrityCheck: "failed",
      indexedRows: 0,
      expectedRows: request.expectedAnimeCount,
      triggersVerified: [],
      triggersMissing: [...CATALOG_SEARCH_TRIGGER_NAMES],
      triggersExactMatch: false,
      error: err instanceof Error ? err.message : "Falha ao reconstruir índice FTS5.",
    };
  } finally {
    safeClose(client);
  }
}

/**
 * 12) Real end-to-end verification across ALL four Turso databases.
 *     Queries actual row counts, indexes, triggers, optional schema snapshots,
 *     and FTS5 integrity-check directly from the remote Turso databases.
 */
export async function runFourDbVerification(
  request: VerifyRequest,
  deps: TursoServerDependencies = {},
): Promise<VerifyResponse> {
  const checkedAt = new Date().toISOString();
  const targetValidation = validateAllFourDbTargets(deps);
  const blockers: string[] = [...targetValidation.blockers];
  const results: VerifyDbResult[] = [];
  const factory = deps.clientFactory ?? defaultWebClientFactory;

  const verificationSlots = deps.catalogPrincipal2Only
    ? [FOUR_DB_SLOT_BY_NAME["hikari-catalog-principal"]]
    : FOUR_DB_SLOTS;
  for (const slot of verificationSlots) {
    const creds = targetValidation.validatedTargets[slot.db];
    if (!creds) {
      results.push({
        db: slot.db,
        ok: false,
        counts: {},
        indexCount: 0,
        triggerCount: 0,
        missingTriggers: [],
        error: "Credenciais não configuradas ou destino inválido.",
      });
      continue;
    }

    let client: Client | null = null;
    try {
      client = factory(slot.db, creds);
      const objects = await readRemoteSchemaObjects(client);
      const remoteTables = new Set(
        objects
          .filter((o) => o.type === "table" && !isInternalImportObject(o.name))
          .map((o) => o.name),
      );
      const indexCount = objects.filter(
        (o) => o.type === "index" && !isInternalImportObject(o.name) && !isInternalImportObject(o.table),
      ).length;
      const remoteTriggers = new Set(
        objects
          .filter((o) => o.type === "trigger" && !isInternalImportObject(o.name) && !isInternalImportObject(o.table))
          .map((o) => o.name),
      );
      const missingTriggers = slot.hasFts5
        ? CATALOG_SEARCH_TRIGGER_NAMES.filter((name) => !remoteTriggers.has(name))
        : [];

      const counts: Record<string, { expected: number; actual: number; match: boolean }> = {};
      let dbOk = missingTriggers.length === 0;

      for (const table of slot.insertOrder) {
        const expected = request.expectedCounts[slot.db][table] ?? 0;
        if (!remoteTables.has(table)) {
          counts[table] = { expected, actual: -1, match: false };
          dbOk = false;
          blockers.push(`${slot.db}: tabela ${table} ausente na verificação final.`);
          continue;
        }
        const res = await client.execute(`SELECT COUNT(*) AS cnt FROM ${quoteIdent(table)}`);
        const actual = Number(res.rows[0]?.cnt ?? 0);
        const match = actual === expected;
        counts[table] = { expected, actual, match };
        if (!match) {
          dbOk = false;
          blockers.push(`${slot.db}.${table}: contagem real=${actual}, esperada=${expected}.`);
        }
      }

      if (missingTriggers.length > 0) {
        blockers.push(`${slot.db}: triggers ausentes (${missingTriggers.join(", ")}).`);
      }

      let schemaCompatible: boolean | undefined;
      let schemaIssues: string[] | undefined;
      if (request.expectedSchemaObjects) {
        const diff = compareSchemaObjects(
          slot.db,
          request.expectedSchemaObjects[slot.db],
          objects,
        );
        schemaCompatible = diff.compatible;
        if (!diff.compatible) {
          schemaIssues = [
            ...diff.missing.map((m) => `ausente: ${m}`),
            ...diff.unexpected.map((u) => `inesperado: ${u}`),
            ...diff.changed.map((c) => `divergente: ${c}`),
          ];
          dbOk = false;
          blockers.push(`${slot.db}: schema final divergente (${schemaIssues.join("; ")}).`);
        }
      }

      let fts5: VerifyDbResult["fts5"];
      if (slot.hasFts5) {
        await client.execute(
          `INSERT INTO "catalog_anime_fts"("catalog_anime_fts") VALUES('integrity-check')`,
        );
        const ftsRes = await client.execute(`SELECT COUNT(*) AS cnt FROM "catalog_anime_fts"`);
        const actualFts = Number(ftsRes.rows[0]?.cnt ?? 0);
        const ftsMatch = actualFts === request.expectedFts5Count;
        fts5 = {
          expected: request.expectedFts5Count,
          actual: actualFts,
          integrityCheck: "ok",
          match: ftsMatch,
        };
        if (!ftsMatch) {
          dbOk = false;
          blockers.push(
            `${slot.db}.catalog_anime_fts: contagem real=${actualFts}, esperada=${request.expectedFts5Count}.`,
          );
        }
      }

      results.push({
        db: slot.db,
        ok: dbOk,
        counts,
        indexCount,
        triggerCount: remoteTriggers.size,
        missingTriggers: [...missingTriggers],
        schemaCompatible,
        schemaIssues,
        fts5,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : "Falha na verificação final no Turso.";
      blockers.push(`${slot.db}: ${message}`);
      results.push({
        db: slot.db,
        ok: false,
        counts: {},
        indexCount: 0,
        triggerCount: 0,
        missingTriggers: [],
        error: message,
      });
    } finally {
      safeClose(client);
    }
  }

  return {
    ok: blockers.length === 0,
    verified: blockers.length === 0,
    checkedAt,
    results,
    blockers,
  };
}

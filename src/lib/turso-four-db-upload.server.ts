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
  TABLE_PRIMARY_KEYS,
  UPLOAD_BATCH_CONFIG,
  classifyBatchError,
  compareSchemaObjects,
  decodeSqlValue,
  isValidSqliteIdentifier,
  utf8ByteLength,
  type BatchUploadRequest,
  type BatchUploadResponse,
  type FourDbLogicalName,
  type Fts5RebuildRequest,
  type Fts5RebuildResponse,
  type PreflightDbStatus,
  type PreflightResponse,
  type ReconcileBatchRequest,
  type ReconcileBatchResponse,
  type ResetRequest,
  type ResetResponse,
  type SchemaCheckRequest,
  type SchemaCheckResponse,
  type SchemaObjectEntry,
  type VerifyDbResult,
  type VerifyRequest,
  type VerifyResponse,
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
    const url = DEFAULT_ENV_READ(slot.urlEnvVar, envOverride);
    const authToken = DEFAULT_ENV_READ(slot.tokenEnvVar, envOverride);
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
  const { targets, missing } = resolveFourDbCredentials(deps.env);
  const slot = FOUR_DB_SLOT_BY_NAME[db];
  const creds = targets[db];
  if (!creds) {
    throw new Error(
      `Credenciais ausentes para ${db} (${missing[db].join(", ")}).`,
    );
  }
  if (!deps.skipHostnameCheckForTests) {
    assertTursoUrlMatchesDatabase(creds.url, slot.db);
  }
  const factory = deps.clientFactory ?? defaultWebClientFactory;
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
        assertTursoUrlMatchesDatabase(creds.url, slot.db);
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
        .filter((obj) => obj.type === "table" && !obj.name.startsWith("catalog_anime_fts_"))
        .map((obj) => obj.name)
        .sort();
      const tableSet = new Set(tables);
      const indexCount = objects.filter((obj) => obj.type === "index").length;
      const triggerCount = objects.filter((obj) => obj.type === "trigger").length;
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
 *    destructive DELETE or INSERT can occur.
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

  // Deterministic composite fingerprint computed server-side
  const fingerprintInput = FOUR_DB_TARGET_NAMES.map(
    (db) => `${db}:${request.snapshots[db].sha256.toLowerCase()}`,
  ).join("|");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(fingerprintInput));
  const sourceFingerprintSha256 = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

  for (const slot of FOUR_DB_SLOTS) {
    const snapshot = request.snapshots[slot.db];
    const creds = targetValidation.validatedTargets[slot.db];

    if (snapshot.fileName.toLowerCase() !== slot.expectedFileName) {
      blockers.push(
        `${slot.db}: arquivo inválido "${snapshot.fileName}" (esperado "${slot.expectedFileName}").`,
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

      // Verify required tables exist locally and remotely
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
 * 3) Safe per-database content reset in strict FK child-to-parent order inside
 *    a single write transaction. Re-verifies schema compatibility first and
 *    preserves tables, indexes, triggers, _turso_migrations and turso_sync_state.
 *    Note: On Cloudflare Workers (stateless across HTTP requests), search triggers
 *    are kept intact during batched upload so an isolate restart can never leave
 *    the catalog missing triggers.
 */
export async function runFourDbReset(
  request: ResetRequest,
  deps: TursoServerDependencies = {},
): Promise<ResetResponse> {
  let client: Client | null = null;
  try {
    client = validateAndOpenSingleClient(request.db, deps);
    const remoteObjects = await readRemoteSchemaObjects(client);
    const diff = compareSchemaObjects(request.db, request.snapshot.schemaObjects, remoteObjects);
    if (!diff.compatible) {
      return {
        ok: false,
        db: request.db,
        deletedTables: [],
        triggersPreserved: diff.remoteTriggerCount,
        triggersSuspended: false,
        error: `Reset bloqueado: schema remoto incompatível em ${request.db}.`,
      };
    }

    const remoteTables = new Set(
      remoteObjects.filter((o) => o.type === "table").map((o) => o.name),
    );
    const deleteOrder = FK_SAFE_DELETE_ORDER[request.db];
    const deletedTables: Array<{ table: string; deletedRows: number }> = [];

    const tx = await client.transaction("write");
    let committed = false;
    try {
      for (const table of deleteOrder) {
        if (!remoteTables.has(table)) continue;
        const result = await tx.execute(`DELETE FROM ${quoteIdent(table)}`);
        deletedTables.push({
          table,
          deletedRows: Number(result.rowsAffected ?? 0),
        });
      }

      if (request.db === "hikari-catalog-principal" && remoteTables.has("catalog_anime_fts")) {
        await tx.execute(`DELETE FROM "catalog_anime_fts"`);
        deletedTables.push({ table: "catalog_anime_fts", deletedRows: 0 });
      }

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

    return {
      ok: true,
      db: request.db,
      deletedTables,
      triggersPreserved: diff.remoteTriggerCount,
      triggersSuspended: false,
    };
  } catch (err) {
    return {
      ok: false,
      db: request.db,
      deletedTables: [],
      triggersPreserved: 0,
      triggersSuspended: false,
      error: err instanceof Error ? err.message : "Falha ao limpar tabelas de destino.",
    };
  } finally {
    safeClose(client);
  }
}

function validateAndBuildBatchStatements(
  request: BatchUploadRequest,
): { statements: InStatement[]; error?: string } {
  const allowedTables = FK_SAFE_INSERT_ORDER[request.db];
  if (!allowedTables.includes(request.table)) {
    return {
      statements: [],
      error: `Tabela "${request.table}" não permitida para o banco ${request.db}.`,
    };
  }

  const pkCols = TABLE_PRIMARY_KEYS[request.table];
  if (!pkCols || pkCols.some((pk) => !request.columns.includes(pk))) {
    return {
      statements: [],
      error: `Chave primária obrigatória ausente no lote de ${request.db}.${request.table}.`,
    };
  }

  if (new Set(request.columns).size !== request.columns.length) {
    return {
      statements: [],
      error: `Colunas duplicadas no lote de ${request.db}.${request.table}.`,
    };
  }

  const quotedTable = quoteIdent(request.table);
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
      error: `Lote excede limite de parâmetros (${totalParams} > ${UPLOAD_BATCH_CONFIG.maxParamsPerBatch}).`,
    };
  }
  if (totalBytes > UPLOAD_BATCH_CONFIG.maxPayloadBytesPerBatch) {
    return {
      statements: [],
      error: `Lote excede tamanho máximo (${totalBytes} > ${UPLOAD_BATCH_CONFIG.maxPayloadBytesPerBatch} bytes).`,
    };
  }

  return { statements };
}

/**
 * 4) Atomically executes one controlled parameterized INSERT batch inside an
 *    explicit write transaction. Rolls back cleanly on any failure so a batch
 *    is never partially committed.
 */
export async function runFourDbBatchUpload(
  request: BatchUploadRequest,
  deps: TursoServerDependencies = {},
): Promise<BatchUploadResponse> {
  const built = validateAndBuildBatchStatements(request);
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

  let client: Client | null = null;
  try {
    client = validateAndOpenSingleClient(request.db, deps);
    const tx = await client.transaction("write");
    let committed = false;
    try {
      for (const stmt of built.statements) {
        await tx.execute(stmt);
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
    };
  } catch (err) {
    return {
      ok: false,
      db: request.db,
      table: request.table,
      batchIndex: request.batchIndex,
      insertedRows: 0,
      classification: classifyBatchError(err),
      error: err instanceof Error ? err.message : "Falha ao gravar lote no Turso.",
    };
  } finally {
    safeClose(client);
  }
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

/**
 * 5) Read-only batch reconciliation by primary key.
 *    Used after ambiguous network/timeout/5xx errors or resume events so the
 *    uploader NEVER blindly replays a committed batch or duplicates records.
 */
export async function runFourDbReconcileBatch(
  request: ReconcileBatchRequest,
  deps: TursoServerDependencies = {},
): Promise<ReconcileBatchResponse> {
  const built = validateAndBuildBatchStatements(request);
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

  const pkCols = TABLE_PRIMARY_KEYS[request.table]!;
  const pkIndexes = pkCols.map((pk) => request.columns.indexOf(pk));
  const quotedTable = quoteIdent(request.table);
  const selectSql = request.columns.map(quoteIdent).join(", ");
  const whereSql = pkCols.map((pk) => `${quoteIdent(pk)} = ?`).join(" AND ");

  let client: Client | null = null;
  try {
    client = validateAndOpenSingleClient(request.db, deps);
    let foundRows = 0;

    for (const row of request.rows) {
      const decodedArgs = row.map((cell) => decodeSqlValue(cell));
      const keyArgs = pkIndexes.map((idx) => decodedArgs[idx]!);

      const res = await client.execute({
        sql: `SELECT ${selectSql} FROM ${quotedTable} WHERE ${whereSql} LIMIT 2`,
        args: keyArgs,
      });

      if (res.rows.length === 0) continue;
      if (res.rows.length > 1) {
        return {
          ok: true,
          db: request.db,
          table: request.table,
          batchIndex: request.batchIndex,
          status: "unknown",
          foundRows,
          expectedRows: request.rows.length,
          reason: "Mais de uma linha encontrada para a mesma chave primária.",
        };
      }

      foundRows += 1;
      const remoteRow = res.rows[0]!;
      for (let i = 0; i < request.columns.length; i += 1) {
        const col = request.columns[i]!;
        if (!sqlValuesEqual(remoteRow[col], decodedArgs[i]!)) {
          return {
            ok: true,
            db: request.db,
            table: request.table,
            batchIndex: request.batchIndex,
            status: "unknown",
            foundRows,
            expectedRows: request.rows.length,
            reason: `Divergência detectada na coluna "${col}" de ${request.table}.`,
          };
        }
      }
    }

    if (foundRows === request.rows.length) {
      return {
        ok: true,
        db: request.db,
        table: request.table,
        batchIndex: request.batchIndex,
        status: "committed",
        foundRows,
        expectedRows: request.rows.length,
      };
    }

    if (foundRows === 0) {
      return {
        ok: true,
        db: request.db,
        table: request.table,
        batchIndex: request.batchIndex,
        status: "not_committed",
        foundRows,
        expectedRows: request.rows.length,
      };
    }

    return {
      ok: true,
      db: request.db,
      table: request.table,
      batchIndex: request.batchIndex,
      status: "unknown",
      foundRows,
      expectedRows: request.rows.length,
      reason: `Lote parcialmente presente no destino (${foundRows}/${request.rows.length}).`,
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
 * 6) Rebuilds catalog_anime_fts in a single pass on hikari-catalog-principal,
 *    runs FTS5 integrity-check, checks count == catalog_anime, and verifies all
 *    search triggers are intact.
 */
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
 * 7) Real end-to-end verification across ALL four Turso databases.
 *    Queries actual row counts, indexes, triggers, optional schema snapshots,
 *    and FTS5 integrity-check directly from the remote Turso databases.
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

  for (const slot of FOUR_DB_SLOTS) {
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
        objects.filter((o) => o.type === "table").map((o) => o.name),
      );
      const indexCount = objects.filter((o) => o.type === "index").length;
      const remoteTriggers = new Set(
        objects.filter((o) => o.type === "trigger").map((o) => o.name),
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

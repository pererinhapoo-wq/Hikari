import { createClient, type Client, type InValue } from "@libsql/client/node";
import { resolve } from "node:path";
import {
  FK_SAFE_DELETE_ORDER,
  FK_SAFE_INSERT_ORDER,
  REAL_EXECUTION_LOCKED_PENDING_AUDIT,
  runTableBatchesWithCheckpoint,
  runWithCatalogTriggersSuspendedAndRebuildFts5,
  saveCheckpointAtomic,
  type FourDbLogicalName,
  type OfflineImportCheckpoint,
  type OfflinePreparationReport,
  type BatchConfig,
  type OfflineBudgetLimits,
} from "./offline-four-db";
import {
  closeFourDbTursoClients,
  executeTursoBatchAtomically,
  openFourDbTursoClients,
  reconcileTursoBatch,
  type FourDbTursoTargetConfig,
} from "./turso-remote-batch";
import {
  TURSO_EXPECTED_SEARCH_TRIGGERS,
  TURSO_EXPECTED_TRIGGER_SQL_DEFINITIONS,
  normalizeSqliteObjectSql,
} from "../turso-catalog-config";

const DATABASE_PATHS: Record<FourDbLogicalName, keyof OfflinePreparationReport["staging"]> = {
  "hikari-catalog-principal": "catalogDbPath",
  "hikari-entities": "entitiesDbPath",
  "hikari-episodes": "episodesDbPath",
  "hikari-public-read": "publicReadDbPath",
};

export interface OfflineFourDbRemoteImportOptions {
  preparation: OfflinePreparationReport;
  targets: FourDbTursoTargetConfig;
  checkpoint: OfflineImportCheckpoint;
  checkpointPath: string;
  batchConfig?: BatchConfig;
  budgetLimits?: OfflineBudgetLimits;
}

export interface OfflineFourDbRemoteImportReport {
  ok: true;
  sourceFingerprintSha256: string;
  resetDatabases: FourDbLogicalName[];
  tables: Array<{ db: FourDbLogicalName; table: string; rows: number; batches: number }>;
  totalRows: number;
  totalBatches: number;
  fts5: { integrityCheck: string; indexedRows: number; expectedRows: number; triggersExactMatch: boolean };
}

/**
 * Replaces content in the four explicitly configured destinations from verified
 * local SQLite staging files. This function is intentionally separate from the
 * CLI authorization guard and must never be called until that guard is audited.
 */
export async function executeOfflineFourDbRemoteImport(
  options: OfflineFourDbRemoteImportOptions,
): Promise<OfflineFourDbRemoteImportReport> {
  const { preparation, checkpoint, checkpointPath } = options;
  if (!preparation.ok || !preparation.staging.keptOnDisk) {
    throw new Error("Preparação offline inválida ou staging não persistido.");
  }
  if (checkpoint.sourceFingerprintSha256 !== preparation.sourceFingerprintSha256) {
    throw new Error("Checkpoint e staging possuem fingerprints diferentes.");
  }
  const paths = {} as Record<FourDbLogicalName, string>;
  for (const db of Object.keys(DATABASE_PATHS) as FourDbLogicalName[]) {
    const field = DATABASE_PATHS[db];
    const path = preparation.staging[field];
    if (typeof path !== "string" || !path.trim()) {
      throw new Error(`Arquivo SQLite local ausente para ${db}.`);
    }
    paths[db] = resolve(path);
  }
  if (REAL_EXECUTION_LOCKED_PENDING_AUDIT) {
    throw new Error("Execução remota bloqueada: REAL_EXECUTION_LOCKED_PENDING_AUDIT=true.");
  }

  const sourceClients = {} as Record<FourDbLogicalName, Client>;
  let remoteClients: ReturnType<typeof openFourDbTursoClients> | null = null;
  const report: OfflineFourDbRemoteImportReport = {
    ok: true,
    sourceFingerprintSha256: preparation.sourceFingerprintSha256,
    resetDatabases: [],
    tables: [],
    totalRows: 0,
    totalBatches: 0,
    fts5: { integrityCheck: "pending", indexedRows: 0, expectedRows: 0, triggersExactMatch: false },
  };

  try {
    for (const db of Object.keys(paths) as FourDbLogicalName[]) {
      sourceClients[db] = createClient({ url: `file:${paths[db]}` });
      const integrity = await sourceClients[db].execute("PRAGMA integrity_check");
      if (String(integrity.rows[0]?.integrity_check ?? "") !== "ok") {
        throw new Error(`SQLite staging corrompido: ${db}.`);
      }
    }

    // Local files are fully validated before opening any remote destination.
    remoteClients = openFourDbTursoClients(options.targets);
    await verifyRemoteReplacementSchemas(remoteClients, sourceClients);

    // Reset is a distinct idempotent phase. No INSERT starts until all four
    // databases have been cleared and that fact is persisted in the checkpoint.
    const resetDone = new Set<FourDbLogicalName>(checkpoint.resetCompletedDbs ?? []);
    report.resetDatabases = [...resetDone];
    if (!checkpoint.resetPhaseCompleted) {
      for (const db of Object.keys(FK_SAFE_DELETE_ORDER) as FourDbLogicalName[]) {
        if (resetDone.has(db)) continue;
        const tx = await remoteClients![db].transaction("write");
        let committed = false;
        try {
          for (const table of FK_SAFE_DELETE_ORDER[db]) {
            await tx.execute(`DELETE FROM "${table}"`);
          }
          await tx.commit();
          committed = true;
        } finally {
          if (!committed) {
            try { await tx.rollback(); } catch { /* Repeated DELETE is safe before inserts begin. */ }
          }
        }
        resetDone.add(db);
        report.resetDatabases.push(db);
        checkpoint.resetCompletedDbs = [...resetDone];
        checkpoint.updatedAt = new Date().toISOString();
        saveCheckpointAtomic(checkpointPath, checkpoint);
      }
      checkpoint.resetPhaseCompleted = true;
      checkpoint.updatedAt = new Date().toISOString();
      saveCheckpointAtomic(checkpointPath, checkpoint);
    }

    const loadTable = async (db: FourDbLogicalName, table: string) => {
      const source = sourceClients[db];
      const info = await source.execute(`PRAGMA table_info("${table}")`);
      const columns = info.rows.map((row) => String(row.name ?? ""));
      if (columns.length === 0 || columns.some((column) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(column))) {
        throw new Error(`Tabela staging inválida ou ausente: ${db}.${table}`);
      }
      const tableRows = await source.execute(`SELECT * FROM "${table}"`);
      const statements = tableRows.rows.map((row) => ({
        sql: `INSERT INTO "${table}" (${columns.map((column) => `"${column}"`).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
        args: columns.map((column) => {
          const value = row[column];
          if (value === null || typeof value === "string" || typeof value === "number" ||
              typeof value === "bigint" || value instanceof Uint8Array) return value as InValue;
          throw new Error(`Valor não suportado em ${db}.${table}.${column}.`);
        }),
      }));
      const batchResult = await runTableBatchesWithCheckpoint({
        db,
        table,
        statements,
        checkpoint,
        checkpointPath,
        batchConfig: options.batchConfig,
        budgetLimits: options.budgetLimits,
        reconcileBatch: async (batch) => reconcileTursoBatch(remoteClients![db], batch),
        executeBatch: async (batch) => executeTursoBatchAtomically(remoteClients![db], batch),
      });
      const rows = statements.length;
      const totalTableBatches = batchResult.executedBatches + batchResult.skippedBatches;
      report.tables.push({ db, table, rows, batches: totalTableBatches });
      report.totalRows += rows;
      report.totalBatches += totalTableBatches;
    };

    // Catalog requires a single FTS5 suspension/rebuild envelope around all
    // three tables so the six search triggers are restored exactly once.
    const catalogFts = await runWithCatalogTriggersSuspendedAndRebuildFts5(
      remoteClients!["hikari-catalog-principal"],
      async () => {
        for (const table of FK_SAFE_INSERT_ORDER["hikari-catalog-principal"]) {
          await loadTable("hikari-catalog-principal", table);
        }
      },
    );
    report.fts5 = {
      integrityCheck: catalogFts.integrityCheck,
      indexedRows: catalogFts.indexedRows,
      expectedRows: catalogFts.expectedRows,
      triggersExactMatch: catalogFts.triggersExactMatch,
    };

    for (const db of [
      "hikari-entities",
      "hikari-episodes",
      "hikari-public-read",
    ] as const) {
      for (const table of FK_SAFE_INSERT_ORDER[db]) await loadTable(db, table);
    }

    checkpoint.state = "completed";
    checkpoint.pendingBatch = null;
    checkpoint.updatedAt = new Date().toISOString();
    saveCheckpointAtomic(checkpointPath, checkpoint);
    return report;
  } finally {
    await Promise.allSettled(Object.values(sourceClients).map((client) => client.close()));
    if (remoteClients) await closeFourDbTursoClients(remoteClients);
  }
}


export interface SqliteSchemaObjectSnapshot {
  type: string;
  name: string;
  sql: string | null;
}

/** Compare complete persisted DDL, including table constraints, indexes and triggers. */
export function diffSqliteSchemaObjects(
  expected: readonly SqliteSchemaObjectSnapshot[],
  actual: readonly SqliteSchemaObjectSnapshot[],
): string[] {
  const key = (object: SqliteSchemaObjectSnapshot) => `${object.type}:${object.name}`;
  const expectedByKey = new Map(expected.map((object) => [key(object), object]));
  const actualByKey = new Map(actual.map((object) => [key(object), object]));
  const differences: string[] = [];

  for (const name of expectedByKey.keys()) {
    if (!actualByKey.has(name)) differences.push(`ausente: ${name}`);
  }
  for (const name of actualByKey.keys()) {
    if (!expectedByKey.has(name)) differences.push(`inesperado: ${name}`);
  }
  for (const [name, expectedObject] of expectedByKey) {
    const actualObject = actualByKey.get(name);
    if (!actualObject) continue;
    const expectedSql = expectedObject.sql === null ? null : normalizeSqliteObjectSql(expectedObject.sql);
    const actualSql = actualObject.sql === null ? null : normalizeSqliteObjectSql(actualObject.sql);
    if (expectedSql !== actualSql) differences.push(`DDL divergente: ${name}`);
  }
  return differences;
}

async function verifyRemoteReplacementSchemas(
  clients: Record<FourDbLogicalName, Client>,
  sources: Record<FourDbLogicalName, Client>,
): Promise<void> {
  for (const db of Object.keys(FK_SAFE_DELETE_ORDER) as FourDbLogicalName[]) {
    const requiredTables = new Set([
      ...FK_SAFE_DELETE_ORDER[db],
      ...FK_SAFE_INSERT_ORDER[db],
      "_turso_migrations",
    ]);
    // turso_sync_state exists only in Catalog Principal and Episodes; it is preserved there.
    if (db === "hikari-catalog-principal" || db === "hikari-episodes") {
      requiredTables.add("turso_sync_state");
    }
    const [sourceObjectsResult, remoteObjectsResult] = await Promise.all([
      sources[db].execute(
        "SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
      ),
      clients[db].execute(
        "SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
      ),
    ]);
    const toSnapshots = (rows: typeof sourceObjectsResult.rows): SqliteSchemaObjectSnapshot[] =>
      rows.map((row) => ({
        type: String(row.type ?? ""),
        name: String(row.name ?? ""),
        sql: row.sql == null ? null : String(row.sql),
      }));
    const sourceObjects = toSnapshots(sourceObjectsResult.rows);
    const remoteObjects = toSnapshots(remoteObjectsResult.rows);
    const sourceTables = new Set(sourceObjects.filter((object) => object.type === "table").map((object) => object.name));
    const missingFromStaging = [...requiredTables].filter((table) => !sourceTables.has(table));
    if (missingFromStaging.length > 0) {
      throw new Error(`Staging contém schema incompleto em ${db}: ${missingFromStaging.join(", ")}.`);
    }

    const differences = diffSqliteSchemaObjects(sourceObjects, remoteObjects);
    if (differences.length > 0) {
      throw new Error(
        `Schema remoto diverge do staging em ${db}; nenhuma tabela foi limpa: ${differences.slice(0, 20).join("; ")}.`,
      );
    }
  }

  const catalogObjects = await clients["hikari-catalog-principal"].execute(
    "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' ORDER BY name",
  );
  const actualTriggers = new Map(catalogObjects.rows.map((row) => [String(row.name ?? ""), String(row.sql ?? "")]));
  const unexpected = [...actualTriggers.keys()].filter(
    (name) => !TURSO_EXPECTED_SEARCH_TRIGGERS.includes(name as typeof TURSO_EXPECTED_SEARCH_TRIGGERS[number]),
  );
  const missingOrChanged = TURSO_EXPECTED_SEARCH_TRIGGERS.filter((name) => {
    const sql = actualTriggers.get(name);
    return !sql || normalizeSqliteObjectSql(sql) !==
      normalizeSqliteObjectSql(TURSO_EXPECTED_TRIGGER_SQL_DEFINITIONS[name]);
  });
  if (unexpected.length > 0 || missingOrChanged.length > 0 ||
      actualTriggers.size !== TURSO_EXPECTED_SEARCH_TRIGGERS.length) {
    throw new Error(
      `Triggers FTS5 ausentes, extras ou divergentes em hikari-catalog-principal; nenhum banco foi limpo. Ausentes/divergentes: ${missingOrChanged.join(", ")}. Extras: ${unexpected.join(", ")}.`,
    );
  }
}

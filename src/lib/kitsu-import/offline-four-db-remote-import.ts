import { createClient, type Client } from "@libsql/client/node";
import { resolve } from "node:path";
import {
  FK_SAFE_DELETE_ORDER,
  FK_SAFE_INSERT_ORDER,
  prepareOfflineStagingStatementSource,
  REAL_EXECUTION_LOCKED_PENDING_AUDIT,
  runTableBatchesWithCheckpoint,
  runWithCatalogTriggersSuspendedAndRebuildFts5,
  saveCheckpointAtomic,
  type FourDbLogicalName,
  type OfflineImportCheckpoint,
  type OfflinePreparationReport,
  type OfflineStagingStatementSource,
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
  type TursoSearchTriggerName,
} from "../turso-catalog-config";

type StagingReadTransaction = Awaited<ReturnType<Client["transaction"]>>;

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
  const sourceTransactions = {} as Partial<Record<FourDbLogicalName, StagingReadTransaction>>;
  const preparedStatementSources = new Map<string, OfflineStagingStatementSource>();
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
      sourceTransactions[db] = await sourceClients[db].transaction("read");
      const foreignKeyCheck = await sourceTransactions[db]!.execute("PRAGMA foreign_key_check");
      if (foreignKeyCheck.rows.length > 0) {
        const firstViolation = foreignKeyCheck.rows[0];
        throw new Error(
          `Foreign-key check falhou no staging ${db}: ${JSON.stringify(firstViolation)}.`,
        );
      }
    }

    // Validate every content table and prepare deterministic page sources before
    // opening a remote connection or allowing the first DELETE.
    for (const db of Object.keys(FK_SAFE_INSERT_ORDER) as FourDbLogicalName[]) {
      const sourceTransaction = sourceTransactions[db];
      if (!sourceTransaction) throw new Error(`Transação de leitura staging ausente: ${db}.`);
      for (const table of FK_SAFE_INSERT_ORDER[db]) {
        const source = await prepareOfflineStagingStatementSource(
          sourceTransaction,
          db,
          table,
          options.batchConfig,
        );
        preparedStatementSources.set(`${db}:${table}`, source);
      }
    }

    // The same read transactions keep a stable local snapshot through schema
    // comparison, reset, plan hashing, reconciliation and all streamed batches.
    remoteClients = openFourDbTursoClients(options.targets);
    const stagingSnapshotClients: Record<FourDbLogicalName, Pick<Client, "execute">> = {
      "hikari-catalog-principal": sourceTransactions["hikari-catalog-principal"]!,
      "hikari-entities": sourceTransactions["hikari-entities"]!,
      "hikari-episodes": sourceTransactions["hikari-episodes"]!,
      "hikari-public-read": sourceTransactions["hikari-public-read"]!,
    };
    await restoreMissingCatalogSearchTriggers(
      remoteClients["hikari-catalog-principal"],
      stagingSnapshotClients["hikari-catalog-principal"],
    );
    await verifyRemoteReplacementSchemas(remoteClients, stagingSnapshotClients);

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
      const statementSource = preparedStatementSources.get(`${db}:${table}`);
      if (!statementSource) throw new Error(`Origem paginada staging ausente: ${db}.${table}.`);
      const batchResult = await runTableBatchesWithCheckpoint({
        db,
        table,
        statementSource,
        checkpoint,
        checkpointPath,
        batchConfig: options.batchConfig,
        budgetLimits: options.budgetLimits,
        reconcileBatch: async (batch) => reconcileTursoBatch(remoteClients![db], batch),
        executeBatch: async (batch) => executeTursoBatchAtomically(remoteClients![db], batch),
      });
      const rows = statementSource.statementCount;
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
    await Promise.allSettled(
      Object.values(sourceTransactions).filter((tx): tx is StagingReadTransaction => Boolean(tx))
        .map((tx) => tx.rollback()),
    );
    await Promise.allSettled(Object.values(sourceClients).map((client) => client.close()));
    if (remoteClients) await closeFourDbTursoClients(remoteClients);
  }
}


/**
 * Repairs only missing canonical catalog search triggers after an interrupted
 * bulk import. Existing trigger SQL is validated before any DDL; a conflicting
 * definition is never replaced. The three backing tables must already match
 * the validated staging schema exactly.
 */
export async function restoreMissingCatalogSearchTriggers(
  remoteCatalogClient: Client,
  stagingCatalogClient: Pick<Client, "execute">,
): Promise<TursoSearchTriggerName[]> {
  const [stagingRows, remoteRows] = await Promise.all([
    stagingCatalogClient.execute(
      "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'",
    ),
    remoteCatalogClient.execute(
      "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'",
    ),
  ]);
  const toMap = (rows: typeof stagingRows.rows) => new Map(
    rows.map((row) => {
      const type = String(row.type ?? "");
      const name = String(row.name ?? "");
      return [`${type}:${name}`, {
        table: String(row.tbl_name ?? ""),
        sql: normalizeSqliteObjectSql(String(row.sql ?? "")),
      }] as const;
    }),
  );
  const expected = toMap(stagingRows.rows);
  const actual = toMap(remoteRows.rows);

  for (const name of ["catalog_anime", "anime_alias", "catalog_anime_fts"] as const) {
    const expectedObject = expected.get(`table:${name}`);
    const actualObject = actual.get(`table:${name}`);
    if (!expectedObject || !actualObject ||
        expectedObject.table !== actualObject.table ||
        expectedObject.sql !== actualObject.sql) {
      throw new Error(
        `Recuperação FTS5 recusada: tabela-base ${name} ausente ou divergente do staging validado.`,
      );
    }
  }

  const missing: TursoSearchTriggerName[] = [];
  for (const name of TURSO_EXPECTED_SEARCH_TRIGGERS) {
    const found = actual.get(`trigger:${name}`);
    if (!found) {
      missing.push(name);
      continue;
    }
    const expectedSql = normalizeSqliteObjectSql(TURSO_EXPECTED_TRIGGER_SQL_DEFINITIONS[name]);
    if (found.sql !== expectedSql || found.table.length === 0) {
      throw new Error(
        `Recuperação FTS5 recusada: definição existente do trigger ${name} diverge; nenhuma definição foi sobrescrita.`,
      );
    }
  }

  if (missing.length === 0) return [];

  const transaction = await remoteCatalogClient.transaction("write");
  let committed = false;
  try {
    for (const name of missing) {
      await transaction.execute(TURSO_EXPECTED_TRIGGER_SQL_DEFINITIONS[name]);
    }
    await transaction.commit();
    committed = true;
  } finally {
    if (!committed) {
      try { await transaction.rollback(); } catch { /* Preserve the original DDL error. */ }
    }
  }

  const restoredRows = await remoteCatalogClient.execute(
    "SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'trigger'",
  );
  const restored = new Map(
    restoredRows.rows.map((row) => [
      String(row.name ?? ""),
      {
        table: String(row.tbl_name ?? ""),
        sql: normalizeSqliteObjectSql(String(row.sql ?? "")),
      },
    ]),
  );
  for (const name of TURSO_EXPECTED_SEARCH_TRIGGERS) {
    const found = restored.get(name);
    if (
      !found ||
      !found.table ||
      found.sql !== normalizeSqliteObjectSql(TURSO_EXPECTED_TRIGGER_SQL_DEFINITIONS[name])
    ) {
      throw new Error(`Recuperação FTS5 incompleta: trigger ${name} não foi restaurado exatamente.`);
    }
  }
  return missing;
}

/**
 * Read-only, fail-closed schema comparison. The validated offline staging
 * databases are the schema contract; compare every persisted SQLite schema
 * object before any DELETE or INSERT can run. This includes columns,
 * constraints, indexes, views, FTS5 virtual-table DDL and triggers.
 *
 * Missing canonical FTS triggers are repaired in a separate, guarded step before this check.
 */
export async function verifyRemoteReplacementSchemas(
  remoteClients: Record<FourDbLogicalName, Client>,
  stagingClients: Record<FourDbLogicalName, Pick<Client, "execute">>,
): Promise<void> {
  for (const db of Object.keys(FK_SAFE_DELETE_ORDER) as FourDbLogicalName[]) {
    const [expectedResult, actualResult] = await Promise.all([
      stagingClients[db].execute(
        "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY type, name",
      ),
      remoteClients[db].execute(
        "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY type, name",
      ),
    ]);

    const toMap = (rows: typeof expectedResult.rows) => new Map(
      rows.map((row) => {
        const type = String(row.type ?? "");
        const name = String(row.name ?? "");
        const table = String(row.tbl_name ?? "");
        const sql = String(row.sql ?? "");
        return [`${type}:${name}`, {
          type,
          name,
          table,
          sql: normalizeSqliteObjectSql(sql),
        }] as const;
      }),
    );
    const expected = toMap(expectedResult.rows);
    const actual = toMap(actualResult.rows);
    const missing: string[] = [];
    const unexpected: string[] = [];
    const changed: string[] = [];

    for (const [key, object] of expected) {
      const found = actual.get(key);
      if (!found) {
        missing.push(`${object.type} ${object.name}`);
      } else if (
        object.table !== found.table ||
        object.sql !== found.sql
      ) {
        // Include bounded DDL excerpts in the preflight error so schema drift
        // can be diagnosed from the Actions log without querying the database
        // again. sqlite_master SQL contains schema definitions, not credentials.
        const expectedSql = object.sql.slice(0, 2_000);
        const actualSql = found.sql.slice(0, 2_000);
        changed.push(
          `${object.type} ${object.name} [expected table=${object.table}; actual table=${found.table}; expected SQL=${expectedSql}; actual SQL=${actualSql}]`,
        );
      }
    }
    for (const [key, object] of actual) {
      if (!expected.has(key)) unexpected.push(`${object.type} ${object.name}`);
    }

    if (missing.length || unexpected.length || changed.length) {
      const details = [
        missing.length ? `ausentes: ${missing.join(", ")}` : "",
        unexpected.length ? `inesperados: ${unexpected.join(", ")}` : "",
        changed.length ? `divergentes: ${changed.join(", ")}` : "",
      ].filter(Boolean).join("; ");
      throw new Error(
        `Schema remoto incompatível em ${db} (${details}). Preflight somente leitura: nenhum banco foi alterado.`,
      );
    }
  }
}

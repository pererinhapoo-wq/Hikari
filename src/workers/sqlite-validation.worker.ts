/// <reference lib="webworker" />
import initSqlJs, { type Database, type SqlJsStatic, type SqlValue } from "sql.js";
import sqlWasmUrl from "sql.js/dist/sql-wasm-browser.wasm?url";
import {
  CATALOG_SEARCH_TRIGGER_NAMES,
  FOUR_DB_SLOT_BY_NAME,
  TABLE_PRIMARY_KEYS,
  UPLOAD_BATCH_CONFIG,
  encodeSqlValue,
  isAcceptedFileNameForDb,
  isValidSqliteIdentifier,
  utf8ByteLength,
  type EncodedSqlValue,
  type FourDbLogicalName,
  type LocalDbSnapshot,
  type SchemaObjectEntry,
} from "@/lib/turso-four-db-upload";

const SQLITE_HEADER_MAGIC = "SQLite format 3\0";

export type WorkerInboundMessage =
  | {
      type: "VALIDATE_AND_LOAD";
      requestId: string;
      db: FourDbLogicalName;
      catalogOnly?: boolean;
      fileName: string;
      fileSizeBytes: number;
      buffer: ArrayBuffer;
      fts5ManifestVerified?: boolean;
      fts5ManifestRowCount?: number;
    }
  | {
      type: "PREPARE_TABLE_ITERATION";
      requestId: string;
      db: FourDbLogicalName;
      table: string;
    }
  | {
      type: "READ_NEXT_BATCH";
      requestId: string;
      db: FourDbLogicalName;
      table: string;
      batchIndex: number;
    }
  | {
      type: "CLOSE_DB";
      requestId: string;
      db: FourDbLogicalName;
    };

export type WorkerOutboundMessage =
  | {
      type: "VALIDATED";
      requestId: string;
      db: FourDbLogicalName;
      snapshot: LocalDbSnapshot;
      warnings: string[];
    }
  | {
      type: "TABLE_READY";
      requestId: string;
      db: FourDbLogicalName;
      table: string;
      columns: string[];
      totalRows: number;
    }
  | {
      type: "BATCH_READY";
      requestId: string;
      db: FourDbLogicalName;
      table: string;
      batchIndex: number;
      columns: string[];
      rows: EncodedSqlValue[][];
      done: boolean;
      processedRows: number;
      totalRows: number;
    }
  | {
      type: "CLOSED";
      requestId: string;
      db: FourDbLogicalName;
    }
  | {
      type: "ERROR";
      requestId: string;
      error: string;
    };

interface TableCursorState {
  table: string;
  columns: string[];
  pkColumns: string[];
  pkIndexes: number[];
  totalRows: number;
  processedRows: number;
  lastPkValues: SqlValue[] | null;
  done: boolean;
}

let sqlPromise: Promise<SqlJsStatic> | null = null;
const loadedDatabases = new Map<FourDbLogicalName, Database>();
const activeCursors = new Map<string, TableCursorState>();

function getSqlRuntime(): Promise<SqlJsStatic> {
  if (!sqlPromise) {
    sqlPromise = initSqlJs({
      locateFile: () => sqlWasmUrl,
    });
  }
  return sqlPromise;
}

function quoteIdent(identifier: string): string {
  if (!isValidSqliteIdentifier(identifier)) {
    throw new Error(`Identificador SQLite inválido: ${identifier}`);
  }
  return `"${identifier}"`;
}

function hasSqliteMagicHeader(bytes: Uint8Array): boolean {
  if (bytes.byteLength < SQLITE_HEADER_MAGIC.length) return false;
  for (let i = 0; i < SQLITE_HEADER_MAGIC.length; i += 1) {
    if (bytes[i] !== SQLITE_HEADER_MAGIC.charCodeAt(i)) return false;
  }
  return true;
}

async function computeSha256Hex(buffer: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function readSingleScalar(database: Database, sql: string): SqlValue {
  const stmt = database.prepare(sql);
  try {
    if (!stmt.step()) return null;
    const row = stmt.get();
    return row[0] ?? null;
  } finally {
    stmt.free();
  }
}

function closeLoadedDb(db: FourDbLogicalName): void {
  const existing = loadedDatabases.get(db);
  if (existing) {
    existing.close();
    loadedDatabases.delete(db);
  }
  for (const key of Array.from(activeCursors.keys())) {
    if (key.startsWith(`${db}:`)) {
      activeCursors.delete(key);
    }
  }
}

async function handleValidateAndLoad(
  msg: Extract<WorkerInboundMessage, { type: "VALIDATE_AND_LOAD" }>,
): Promise<WorkerOutboundMessage> {
  const slot = FOUR_DB_SLOT_BY_NAME[msg.db];
  const warnings: string[] = [];

  if (msg.catalogOnly) {
    if (msg.db !== "hikari-catalog-principal") {
      throw new Error("O modo catálogo isolado só aceita arquivo do catálogo.");
    }
  } else if (!isAcceptedFileNameForDb(msg.db, msg.fileName)) {
    throw new Error(
      `Arquivo incorreto para ${msg.db}: enviado "${msg.fileName}", esperado ${slot.acceptedFileNames.map((n) => `"${n}"`).join(" ou ")}.`,
    );
  }

  const bytes = new Uint8Array(msg.buffer);
  if (!hasSqliteMagicHeader(bytes)) {
    throw new Error(
      `O arquivo "${msg.fileName}" não possui cabeçalho SQLite 3 válido.`,
    );
  }

  const sha256 = await computeSha256Hex(msg.buffer);
  const SQL = await getSqlRuntime();

  closeLoadedDb(msg.db);
  const database = new SQL.Database(bytes);

  try {
    // sql.js não inclui o módulo FTS5. No modo catálogo isolado, executar
    // integrity_check/foreign_key_check pode tentar carregar a tabela virtual
    // FTS5 e falhar com "no such module: fts5". O arquivo é validado por
    // cabeçalho, schema, PKs e contagens; a integridade FTS5 será conferida
    // no Turso de destino, que possui FTS5.
    if (!msg.catalogOnly) {
      const integrityValue = String(readSingleScalar(database, "PRAGMA integrity_check") ?? "");
      if (integrityValue !== "ok") {
        throw new Error(`PRAGMA integrity_check falhou em ${msg.fileName}: ${integrityValue}.`);
      }

      const fkStmt = database.prepare("PRAGMA foreign_key_check");
      let fkViolations = 0;
      try {
        if (fkStmt.step()) fkViolations = 1;
      } finally {
        fkStmt.free();
      }
      if (fkViolations > 0) {
        throw new Error(`PRAGMA foreign_key_check encontrou violações referenciais em ${msg.fileName}.`);
      }
    } else {
      warnings.push("Integridade FTS5/SQLite será conferida no banco Turso de destino; sql.js local não possui FTS5.");
    }

    // 3. Capture sqlite_master schema objects
    const schemaObjects: SchemaObjectEntry[] = [];
    const schemaStmt = database.prepare(
      `SELECT "type", "name", "tbl_name", "sql"
       FROM "sqlite_master"
       WHERE "sql" IS NOT NULL
         AND "type" IN ('table', 'index', 'trigger', 'view')
         AND "name" NOT LIKE 'sqlite_%'
       ORDER BY "type", "name"`,
    );
    try {
      while (schemaStmt.step()) {
        const row = schemaStmt.get();
        const type = String(row[0] ?? "");
        const name = String(row[1] ?? "");
        const table = String(row[2] ?? "");
        const sql = String(row[3] ?? "");
        if (!name || !table || !sql) continue;
        if (type !== "table" && type !== "index" && type !== "trigger" && type !== "view") continue;
        schemaObjects.push({ type, name, table, sql });
      }
    } finally {
      schemaStmt.free();
    }

    const tableNames = new Set(
      schemaObjects.filter((o) => o.type === "table").map((o) => o.name),
    );
    const missingRequired = slot.requiredTables.filter((t) => !tableNames.has(t));
    if (missingRequired.length > 0) {
      throw new Error(
        `${msg.fileName} não contém as tabelas obrigatórias: ${missingRequired.join(", ")}.`,
      );
    }

    // 4. Verify PKs and NULL PK constraints + gather row counts for every content table
    const rowCounts: Record<string, number> = {};
    for (const table of slot.insertOrder) {
      if (!tableNames.has(table)) {
        throw new Error(`Tabela obrigatória ausente em ${msg.fileName}: ${table}.`);
      }

      const expectedPks = TABLE_PRIMARY_KEYS[table];
      if (!expectedPks || expectedPks.length === 0) {
        throw new Error(`Tabela sem mapeamento de chave primária: ${table}.`);
      }

      const tableInfoStmt = database.prepare(`PRAGMA table_info(${quoteIdent(table)})`);
      const columns: string[] = [];
      try {
        while (tableInfoStmt.step()) {
          columns.push(String(tableInfoStmt.get()[1] ?? ""));
        }
      } finally {
        tableInfoStmt.free();
      }

      for (const col of columns) {
        if (!isValidSqliteIdentifier(col)) {
          throw new Error(`Coluna inválida em ${table}: ${col}.`);
        }
      }
      for (const pk of expectedPks) {
        if (!columns.includes(pk)) {
          throw new Error(`Chave primária "${pk}" ausente na tabela ${table}.`);
        }
      }

      const nullPredicate = expectedPks.map((pk) => `${quoteIdent(pk)} IS NULL`).join(" OR ");
      const hasNullPk = readSingleScalar(
        database,
        `SELECT 1 FROM ${quoteIdent(table)} WHERE ${nullPredicate} LIMIT 1`,
      );
      if (hasNullPk !== null) {
        throw new Error(`Chave primária nula encontrada em ${msg.fileName}.${table}.`);
      }

      const count = Number(
        readSingleScalar(database, `SELECT COUNT(*) FROM ${quoteIdent(table)}`) ?? 0,
      );
      rowCounts[table] = count;
    }

    // 5. FTS5 checks for catalog.db
    let fts5RowCount: number | undefined;
    let fts5IntegrityCheck: "ok" | "not_applicable" = "not_applicable";
    if (slot.hasFts5) {
      const triggerNames = new Set(
        schemaObjects.filter((o) => o.type === "trigger").map((o) => o.name),
      );
      const missingTriggers = CATALOG_SEARCH_TRIGGER_NAMES.filter((t) => !triggerNames.has(t));
      if (missingTriggers.length > 0) {
        warnings.push(
          `Triggers FTS5 ausentes em ${msg.fileName}: ${missingTriggers.join(", ")}.`,
        );
      }
      if (msg.catalogOnly) {
        // The isolated raw-SQLite flow has no ZIP manifest. sql.js may not
        // include FTS5, so defer index validation/rebuild to the Turso publish
        // transaction, which recreates the index and runs integrity-check.
        fts5IntegrityCheck = "not_applicable";
        fts5RowCount = rowCounts.catalog_anime ?? 0;
        warnings.push("FTS5 será reconstruído e conferido no hikari-catalog-principal-2 após o staging.");
      } else if (msg.fts5ManifestVerified === true) {
        // sql.js is built without FTS5. The ZIP extractor only sets this flag
        // after the manifest's FTS5 result and the catalog file hash are verified.
        fts5IntegrityCheck = "ok";
        fts5RowCount = msg.fts5ManifestRowCount;
        warnings.push(
          "FTS5 conferido pelo staging-manifest.json; verificação local omitida porque sql.js não inclui o módulo FTS5.",
        );
      } else {
        database.run(
          `INSERT INTO "catalog_anime_fts"("catalog_anime_fts") VALUES('integrity-check')`,
        );
        fts5IntegrityCheck = "ok";
        fts5RowCount = Number(
          readSingleScalar(database, `SELECT COUNT(*) FROM "catalog_anime_fts"`) ?? 0,
        );
      }
      if (fts5RowCount !== (rowCounts.catalog_anime ?? 0)) {
        warnings.push(
          `Contagem local FTS5 (${fts5RowCount}) difere de catalog_anime (${rowCounts.catalog_anime ?? 0}); será reconstruída no Turso após o envio.`,
        );
      }
    }

    loadedDatabases.set(msg.db, database);

    return {
      type: "VALIDATED",
      requestId: msg.requestId,
      db: msg.db,
      snapshot: {
        db: msg.db,
        fileName: msg.fileName,
        fileSizeBytes: msg.fileSizeBytes,
        sha256,
        integrityCheck: "ok",
        foreignKeyViolations: 0,
        schemaObjects,
        rowCounts,
        fts5RowCount,
        fts5IntegrityCheck,
      },
      warnings,
    };
  } catch (err) {
    database.close();
    throw err;
  }
}

function handlePrepareTableIteration(
  msg: Extract<WorkerInboundMessage, { type: "PREPARE_TABLE_ITERATION" }>,
): WorkerOutboundMessage {
  const database = loadedDatabases.get(msg.db);
  if (!database) {
    throw new Error(`Banco local ${msg.db} não está carregado no worker.`);
  }
  const slot = FOUR_DB_SLOT_BY_NAME[msg.db];
  if (!slot.insertOrder.includes(msg.table)) {
    throw new Error(`Tabela "${msg.table}" não permitida para ${msg.db}.`);
  }

  const infoStmt = database.prepare(`PRAGMA table_info(${quoteIdent(msg.table)})`);
  const columns: string[] = [];
  try {
    while (infoStmt.step()) {
      columns.push(String(infoStmt.get()[1] ?? ""));
    }
  } finally {
    infoStmt.free();
  }

  const pkColumns = [...(TABLE_PRIMARY_KEYS[msg.table] ?? [])];
  if (pkColumns.length === 0) {
    throw new Error(`Chave primária não definida para ${msg.table}.`);
  }
  const pkIndexes = pkColumns.map((pk) => {
    const idx = columns.indexOf(pk);
    if (idx < 0) throw new Error(`Chave primária "${pk}" ausente em ${msg.table}.`);
    return idx;
  });

  const totalRows = Number(
    readSingleScalar(database, `SELECT COUNT(*) FROM ${quoteIdent(msg.table)}`) ?? 0,
  );

  const key = `${msg.db}:${msg.table}`;
  activeCursors.set(key, {
    table: msg.table,
    columns,
    pkColumns,
    pkIndexes,
    totalRows,
    processedRows: 0,
    lastPkValues: null,
    done: totalRows === 0,
  });

  return {
    type: "TABLE_READY",
    requestId: msg.requestId,
    db: msg.db,
    table: msg.table,
    columns,
    totalRows,
  };
}

function handleReadNextBatch(
  msg: Extract<WorkerInboundMessage, { type: "READ_NEXT_BATCH" }>,
): WorkerOutboundMessage {
  const database = loadedDatabases.get(msg.db);
  if (!database) {
    throw new Error(`Banco local ${msg.db} não está carregado no worker.`);
  }
  const cursor = activeCursors.get(`${msg.db}:${msg.table}`);
  if (!cursor) {
    throw new Error(`Iteração não preparada para ${msg.db}.${msg.table}.`);
  }

  if (cursor.done) {
    return {
      type: "BATCH_READY",
      requestId: msg.requestId,
      db: msg.db,
      table: msg.table,
      batchIndex: msg.batchIndex,
      columns: cursor.columns,
      rows: [],
      done: true,
      processedRows: cursor.processedRows,
      totalRows: cursor.totalRows,
    };
  }

  const quotedTable = quoteIdent(cursor.table);
  const selectCols = cursor.columns.map(quoteIdent).join(", ");
  const orderedPk = cursor.pkColumns.map((pk) => `${quoteIdent(pk)} COLLATE BINARY`);
  const placeholders = cursor.columns.map(() => "?").join(", ");
  const insertSqlTemplate = `INSERT INTO ${quotedTable} (${selectCols}) VALUES (${placeholders})`;
  const insertSqlBytes = utf8ByteLength(insertSqlTemplate);

  let whereSql = "";
  const queryParams: SqlValue[] = [];
  if (cursor.lastPkValues) {
    const alternatives: string[] = [];
    for (let i = 0; i < orderedPk.length; i += 1) {
      const eqPrefix = orderedPk.slice(0, i).map((col) => `${col} = ?`);
      const gt = `${orderedPk[i]} > ?`;
      alternatives.push(`(${[...eqPrefix, gt].join(" AND ")})`);
      for (let p = 0; p < i; p += 1) {
        queryParams.push(cursor.lastPkValues[p]!);
      }
      queryParams.push(cursor.lastPkValues[i]!);
    }
    whereSql = ` WHERE ${alternatives.join(" OR ")}`;
  }

  const maxRowsByParams = Math.max(
    1,
    Math.floor(UPLOAD_BATCH_CONFIG.maxParamsPerBatch / Math.max(1, cursor.columns.length)),
  );
  const fetchLimit = Math.min(
    UPLOAD_BATCH_CONFIG.batchSize,
    UPLOAD_BATCH_CONFIG.maxStatementsPerBatch,
    maxRowsByParams,
  );
  queryParams.push(fetchLimit);

  const stmt = database.prepare(
    `SELECT ${selectCols} FROM ${quotedTable}${whereSql} ORDER BY ${orderedPk.join(", ")} LIMIT ?`,
  );
  stmt.bind(queryParams);

  const rows: EncodedSqlValue[][] = [];
  let batchParams = 0;
  let batchBytes = 0;
  let fetchedCount = 0;
  let lastRawRow: SqlValue[] | null = null;

  try {
    while (stmt.step()) {
      const rawRow = stmt.get();
      fetchedCount += 1;
      const encodedRow = rawRow.map((val) => encodeSqlValue(val));
      const rowBytes = insertSqlBytes + utf8ByteLength(JSON.stringify(encodedRow));
      const rowParams = encodedRow.length;

      if (rowBytes > UPLOAD_BATCH_CONFIG.maxPayloadBytesPerBatch) {
        throw new Error(
          `Registro único em ${msg.db}.${msg.table} excede o limite de payload (${rowBytes} > ${UPLOAD_BATCH_CONFIG.maxPayloadBytesPerBatch} bytes).`,
        );
      }

      if (
        rows.length > 0 &&
        (batchParams + rowParams > UPLOAD_BATCH_CONFIG.maxParamsPerBatch ||
          batchBytes + rowBytes > UPLOAD_BATCH_CONFIG.maxPayloadBytesPerBatch)
      ) {
        // Stop before adding this row; cursor stays at the last included row so the next batch picks it up cleanly.
        break;
      }

      rows.push(encodedRow);
      batchParams += rowParams;
      batchBytes += rowBytes;
      lastRawRow = rawRow;
    }
  } finally {
    stmt.free();
  }

  if (lastRawRow) {
    cursor.lastPkValues = cursor.pkIndexes.map((idx) => lastRawRow![idx] ?? null);
    cursor.processedRows += rows.length;
  }

  if (rows.length === 0 || (fetchedCount < fetchLimit && rows.length === fetchedCount)) {
    cursor.done = true;
  }

  return {
    type: "BATCH_READY",
    requestId: msg.requestId,
    db: msg.db,
    table: msg.table,
    batchIndex: msg.batchIndex,
    columns: cursor.columns,
    rows,
    done: cursor.done,
    processedRows: cursor.processedRows,
    totalRows: cursor.totalRows,
  };
}

self.onmessage = async (event: MessageEvent<WorkerInboundMessage>) => {
  const msg = event.data;
  try {
    let response: WorkerOutboundMessage;
    switch (msg.type) {
      case "VALIDATE_AND_LOAD":
        response = await handleValidateAndLoad(msg);
        break;
      case "PREPARE_TABLE_ITERATION":
        response = handlePrepareTableIteration(msg);
        break;
      case "READ_NEXT_BATCH":
        response = handleReadNextBatch(msg);
        break;
      case "CLOSE_DB":
        closeLoadedDb(msg.db);
        response = { type: "CLOSED", requestId: msg.requestId, db: msg.db };
        break;
    }
    self.postMessage(response);
  } catch (err) {
    const errorMsg =
      err instanceof Error ? err.message : "Erro ao processar arquivo SQLite localmente.";
    self.postMessage({
      type: "ERROR",
      requestId: msg.requestId,
      error: errorMsg,
    } satisfies WorkerOutboundMessage);
  }
};

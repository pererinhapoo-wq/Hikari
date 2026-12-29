import initSqlJs from "sql.js/dist/sql-wasm-inline.js";

type ValidateMessage = {
  id: string;
  fileName: string;
  buffer: ArrayBuffer;
  expectedTables: string[];
};

type ValidateResult = {
  id: string;
  ok: boolean;
  fileName: string;
  sizeBytes: number;
  sha256: string;
  schemaSha256: string;
  integrity: string;
  foreignKeyViolations: number;
  objects: Array<{ type: string; name: string; table: string; sql: string | null }>;
  tables: Array<{ name: string; rows: number; columns: Array<{ name: string; type: string; notNull: boolean; primaryKey: boolean; defaultValue: unknown }> }>;
  missingTables: string[];
  error?: string;
};

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<ValidateMessage>) => void) | null;
  postMessage: (message: ValidateResult) => void;
};

function hex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer), (value) => value.toString(16).padStart(2, "0")).join("");
}

function queryRows(db: { exec: (sql: string) => Array<{ columns: string[]; values: unknown[][] }> }, sql: string): unknown[][] {
  return db.exec(sql)[0]?.values ?? [];
}

scope.onmessage = async (event: MessageEvent<ValidateMessage>) => {
  const { id, fileName, buffer, expectedTables } = event.data;
  let db: { exec: (sql: string) => Array<{ columns: string[]; values: unknown[][] }>; close: () => void } | null = null;

  try {
    if (buffer.byteLength < 100 || buffer.byteLength > 256 * 1024 * 1024) {
      throw new Error("Arquivo fora do limite permitido (100 bytes a 256 MiB).");
    }

    const bytes = new Uint8Array(buffer);
    const signature = new TextDecoder().decode(bytes.subarray(0, 16));
    if (signature !== "SQLite format 3\u0000") {
      throw new Error("O arquivo não possui cabeçalho SQLite válido.");
    }

    const [fileHash, SQL] = await Promise.all([
      crypto.subtle.digest("SHA-256", buffer),
      initSqlJs(),
    ]);
    db = new SQL.Database(bytes);

    const integrityRows = queryRows(db, "PRAGMA integrity_check");
    const integrity = String(integrityRows[0]?.[0] ?? "sem resultado");
    if (integrity !== "ok") {
      throw new Error(`PRAGMA integrity_check falhou: ${integrity.slice(0, 500)}`);
    }

    const foreignKeyViolations = queryRows(db, "PRAGMA foreign_key_check").length;
    const objectRows = queryRows(
      db,
      "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY type, name",
    );
    const objects = objectRows.map((row) => ({
      type: String(row[0] ?? ""),
      name: String(row[1] ?? ""),
      table: String(row[2] ?? ""),
      sql: row[3] == null ? null : String(row[3]),
    }));

    const tableNames = queryRows(
      db,
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    ).map((row) => String(row[0] ?? ""));

    const tables = tableNames.map((name) => {
      const escaped = name.replace(/"/g, '""');
      const rows = queryRows(db!, `SELECT COUNT(*) FROM "${escaped}"`);
      const columns = queryRows(db!, `PRAGMA table_info("${escaped}")`).map((row) => ({
        name: String(row[1] ?? ""),
        type: String(row[2] ?? ""),
        notNull: Number(row[3] ?? 0) === 1,
        defaultValue: row[4] ?? null,
        primaryKey: Number(row[5] ?? 0) > 0,
      }));
      return { name, rows: Number(rows[0]?.[0] ?? 0), columns };
    });

    const schemaBytes = new TextEncoder().encode(JSON.stringify(objects));
    const schemaHash = await crypto.subtle.digest("SHA-256", schemaBytes);
    const available = new Set(tableNames);
    const missingTables = expectedTables.filter((name) => !available.has(name));

    const result: ValidateResult = {
      id,
      ok: foreignKeyViolations === 0 && missingTables.length === 0,
      fileName,
      sizeBytes: buffer.byteLength,
      sha256: hex(fileHash),
      schemaSha256: hex(schemaHash),
      integrity,
      foreignKeyViolations,
      objects,
      tables,
      missingTables,
    };
    scope.postMessage(result);
  } catch (error) {
    scope.postMessage({
      id,
      ok: false,
      fileName,
      sizeBytes: buffer.byteLength,
      sha256: "",
      schemaSha256: "",
      integrity: "failed",
      foreignKeyViolations: -1,
      objects: [],
      tables: [],
      missingTables: [],
      error: error instanceof Error ? error.message : String(error),
    } satisfies ValidateResult);
  } finally {
    db?.close();
  }
};

export {};

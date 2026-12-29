import { createHash, randomUUID } from "node:crypto";
import {
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Client, InStatement } from "@libsql/client/web";
import {
  TURSO_CATALOG_PRIMARY_EXPECTED_INDEXES,
  TURSO_EPISODES_EXPECTED_INDEXES,
  TURSO_EXPECTED_SEARCH_TRIGGERS,
  TURSO_FTS5_COMBINED_TEXT_EXPR,
  TURSO_PUBLIC_READ_EXPECTED_INDEXES,
} from "../turso-catalog-config";
import type {
  BackupValidationResult,
  FourDbBackupManifest,
  FourDbClients,
  ManagedTursoDbName,
  PerDbBackupManifestEntry,
} from "./replace-content.server";

export const BACKUP_DB_ORDER: readonly ManagedTursoDbName[] = [
  "hikari-catalog",
  "hikari-entities",
  "hikari-episodes",
  "hikari-public-read",
] as const;

export const FTS5_SHADOW_TABLE_PREFIX = "catalog_anime_fts_";
const SHA256_HEX_REGEX = /^[a-f0-9]{64}$/i;

export const REQUIRED_TABLES_BY_DB: Record<ManagedTursoDbName, readonly string[]> = {
  "hikari-catalog": [
    "_turso_migrations",
    "catalog_anime",
    "anime_alias",
    "catalog_anime_id_alias",
  ],
  "hikari-entities": [
    "_turso_migrations",
    "catalog_character",
    "catalog_studio",
    "catalog_company",
    "catalog_person",
    "anime_character",
    "character_voice_actor",
    "anime_studio",
    "anime_company",
    "anime_staff",
  ],
  "hikari-episodes": [
    "_turso_migrations",
    "catalog_season",
    "catalog_episode",
    "episode_sources",
  ],
  "hikari-public-read": [
    "_turso_migrations",
    "public_anime_projection",
    "public_episode_projection",
    "public_anime_alias_projection",
  ],
};

export const EXPECTED_INDEXES_BY_DB: Record<ManagedTursoDbName, readonly string[]> = {
  "hikari-catalog": [...TURSO_CATALOG_PRIMARY_EXPECTED_INDEXES],
  "hikari-entities": [
    "anime_character_characterId_idx",
    "character_voice_actor_personId_idx",
    "character_voice_actor_lookup_idx",
    "anime_studio_studioId_idx",
    "anime_company_companyId_idx",
    "anime_staff_personId_idx",
  ],
  "hikari-episodes": [...TURSO_EPISODES_EXPECTED_INDEXES],
  "hikari-public-read": [...TURSO_PUBLIC_READ_EXPECTED_INDEXES],
};

export const EXPECTED_TRIGGERS_BY_DB: Record<ManagedTursoDbName, readonly string[]> = {
  "hikari-catalog": [...TURSO_EXPECTED_SEARCH_TRIGGERS],
  "hikari-entities": [],
  "hikari-episodes": [],
  "hikari-public-read": [],
};

const CORE_CATALOG_INDEXES = TURSO_CATALOG_PRIMARY_EXPECTED_INDEXES.filter(
  (name) =>
    !name.startsWith("anime_character_") &&
    !name.startsWith("character_voice_actor_") &&
    !name.startsWith("anime_studio_") &&
    !name.startsWith("anime_company_") &&
    !name.startsWith("anime_staff_"),
);

export interface RestoreEvidenceDocument {
  version: 1;
  db: ManagedTursoDbName;
  targetHostname?: string;
  restoreValidationId: string;
  restoreVerifiedAt: string;
  dumpLocation: string;
  dumpChecksum: string;
  dumpSizeBytes: number;
  isolatedRestoreTarget: string;
  sqliteIntegrityCheck: string;
  migrationsPresent: boolean;
  migrationsCount: number;
  tables: string[];
  missingRequiredTables: string[];
  indexes: string[];
  missingExpectedIndexes: string[];
  triggers: string[];
  missingExpectedTriggers: string[];
  fts5Integrity: {
    checked: boolean;
    ok: boolean;
    tablePresent: boolean;
    rowCount: number;
    error?: string;
  };
  sourceRowCounts: Record<string, number>;
  restoredRowCounts: Record<string, number>;
  rowCountsMatch: boolean;
  integrityVerified: boolean;
  errors: string[];
}

export interface LogicalDumpExportResult {
  db: ManagedTursoDbName;
  sql: string;
  sha256: string;
  sizeBytes: number;
  tables: string[];
  indexes: string[];
  triggers: string[];
  fts5Tables: string[];
  sourceRowCounts: Record<string, number>;
}

export interface FourDbBackupCreationResult {
  ok: boolean;
  batchId: string;
  createdAt: string;
  outputDir: string;
  manifestPath: string | null;
  reportPath: string;
  manifest: FourDbBackupManifest | null;
  evidences: RestoreEvidenceDocument[];
  errors: string[];
}

export interface ManifestFileVerificationResult extends BackupValidationResult {
  verifiedEvidenceByDb: Partial<Record<ManagedTursoDbName, RestoreEvidenceDocument>>;
}

function assertSafeIdentifier(name: string): string {
  if (!/^[a-zA-Z0-9_]+$/.test(name)) {
    throw new Error(`Identificador SQL inválido: "${name}"`);
  }
  return `"${name}"`;
}

function isFts5ShadowTable(tableName: string): boolean {
  return tableName.startsWith(FTS5_SHADOW_TABLE_PREFIX);
}

function isVirtualTableSql(sql: string | null | undefined): boolean {
  return typeof sql === "string" && /^\s*CREATE\s+VIRTUAL\s+TABLE\b/i.test(sql);
}

export function encodeSqlLiteral(value: unknown): string {
  if (value === null || value === undefined) {
    return "NULL";
  }
  if (typeof value === "boolean") {
    return value ? "1" : "0";
  }
  if (typeof value === "bigint") {
    return value.toString(10);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return "NULL";
    return String(value);
  }
  if (value instanceof Uint8Array) {
    return `X'${Buffer.from(value).toString("hex")}'`;
  }
  if (value instanceof ArrayBuffer) {
    return `X'${Buffer.from(new Uint8Array(value)).toString("hex")}'`;
  }
  const str = String(value);
  if (str.includes("\0")) {
    return `CAST(X'${Buffer.from(str, "utf8").toString("hex")}' AS TEXT)`;
  }
  return `'${str.replace(/'/g, "''")}'`;
}

export function sha256String(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

export async function sha256File(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}

function wrapReadOnlyForBackup(client: Client): Client {
  const block = (op: string) => () => {
    throw new Error(`Backup somente leitura bloqueou operação: ${op}`);
  };
  return {
    get closed() {
      return client.closed;
    },
    get protocol() {
      return client.protocol;
    },
    execute: (stmt: InStatement) => {
      const sql = (typeof stmt === "string" ? stmt : stmt.sql)
        .replace(/--[^\n]*/g, " ")
        .replace(/\/\*[\s\S]*?\*\//g, " ")
        .replace(/'(?:''|[^'])*'/g, " '' ")
        .trim();
      const single = sql.replace(/;\s*$/, "").trim();
      if (
        !single ||
        single.includes(";") ||
        !/^(?:SELECT\b|PRAGMA\s+table_info\s*\()/i.test(single)
      ) {
        throw new Error(`Backup somente leitura bloqueou SQL não permitido: ${single.slice(0, 40)}`);
      }
      return client.execute(stmt);
    },
    executeMultiple: block("executeMultiple"),
    batch: block("batch"),
    transaction: block("transaction"),
    close: () => client.close(),
  } as unknown as Client;
}

function buildExpectedIndexesForDb(
  dbName: ManagedTursoDbName,
  sourceTables: ReadonlySet<string>,
): readonly string[] {
  if (dbName !== "hikari-catalog") {
    return EXPECTED_INDEXES_BY_DB[dbName];
  }
  const hasLegacyEntityTables = sourceTables.has("anime_character");
  return hasLegacyEntityTables
    ? EXPECTED_INDEXES_BY_DB["hikari-catalog"]
    : CORE_CATALOG_INDEXES;
}

function rowCountsEqual(
  a: Record<string, number>,
  b: Record<string, number>,
): { equal: boolean; diffs: string[] } {
  const diffs: string[] = [];
  const allKeys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of Array.from(allKeys).sort()) {
    const av = a[key];
    const bv = b[key];
    if (av !== bv) {
      diffs.push(`${key}: esperado=${String(av)} restaurado=${String(bv)}`);
    }
  }
  return { equal: diffs.length === 0, diffs };
}

/**
 * Exporta dump lógico SQL completo e somente leitura de um banco libSQL/Turso,
 * preservando tabelas, índices, triggers, FTS5, `_turso_migrations` e todos os registros.
 */
export async function exportDatabaseLogicalDump(
  dbName: ManagedTursoDbName,
  rawClient: Client,
): Promise<LogicalDumpExportResult> {
  const client = wrapReadOnlyForBackup(rawClient);
  const masterRes = await client.execute(
    `SELECT "type", "name", "tbl_name", "sql"
     FROM "sqlite_master"
     WHERE "name" NOT LIKE 'sqlite_%'
     ORDER BY CASE "type" WHEN 'table' THEN 1 WHEN 'index' THEN 2 WHEN 'trigger' THEN 3 ELSE 4 END, "name" ASC`,
  );

  const tableDefs: Array<{ name: string; sql: string; isVirtual: boolean }> = [];
  const indexDefs: Array<{ name: string; sql: string }> = [];
  const triggerDefs: Array<{ name: string; sql: string }> = [];
  const fts5Tables: string[] = [];

  for (const raw of masterRes.rows) {
    const r = raw as Record<string, unknown>;
    const type = String(r.type ?? "");
    const name = String(r.name ?? "");
    const sql = typeof r.sql === "string" ? r.sql.trim() : "";
    if (!name || !sql) continue;

    if (type === "table") {
      if (isFts5ShadowTable(name)) continue;
      const isVirtual = isVirtualTableSql(sql);
      if (isVirtual && /USING\s+fts5\b/i.test(sql)) {
        fts5Tables.push(name);
      }
      tableDefs.push({ name, sql, isVirtual });
    } else if (type === "index") {
      indexDefs.push({ name, sql });
    } else if (type === "trigger") {
      triggerDefs.push({ name, sql });
    }
  }

  const lines: string[] = [
    `-- Hikari Turso logical backup dump`,
    `-- Database: ${dbName}`,
    `-- GeneratedAt: ${new Date().toISOString()}`,
    `PRAGMA foreign_keys = OFF;`,
    ``,
  ];

  // 1. CREATE TABLE / CREATE VIRTUAL TABLE
  for (const tbl of tableDefs) {
    lines.push(`${tbl.sql.replace(/;+\s*$/, "")};`);
  }
  lines.push(``);

  // 2. Data rows for every regular table (including _turso_migrations and turso_sync_state)
  const sourceRowCounts: Record<string, number> = {};
  const tableNameSet = new Set(tableDefs.map((t) => t.name));

  for (const tbl of tableDefs) {
    const safeTable = assertSafeIdentifier(tbl.name);
    if (tbl.isVirtual) {
      const cntRes = await client.execute(`SELECT COUNT(*) AS cnt FROM ${safeTable}`);
      sourceRowCounts[tbl.name] = Number(
        (cntRes.rows[0] as Record<string, unknown> | undefined)?.cnt ?? 0,
      );
      continue;
    }

    const colInfo = await client.execute(`PRAGMA table_info(${safeTable})`);
    const columns = colInfo.rows
      .map((row) => String((row as Record<string, unknown>).name ?? ""))
      .filter(Boolean);
    if (columns.length === 0) {
      sourceRowCounts[tbl.name] = 0;
      continue;
    }

    const safeCols = columns.map(assertSafeIdentifier).join(", ");
    const dataRes = await client.execute(`SELECT ${safeCols} FROM ${safeTable}`);
    sourceRowCounts[tbl.name] = dataRes.rows.length;

    for (const row of dataRes.rows) {
      const rec = row as Record<string, unknown>;
      const values = columns.map((col, idx) => {
        const val = Object.prototype.hasOwnProperty.call(rec, col)
          ? rec[col]
          : (row as unknown as unknown[])[idx];
        return encodeSqlLiteral(val);
      });
      lines.push(`INSERT INTO ${safeTable} (${safeCols}) VALUES (${values.join(", ")});`);
    }
    if (dataRes.rows.length > 0) lines.push(``);
  }

  // 3. Rebuild FTS5 index BEFORE creating triggers so rows match source identically
  for (const ftsTable of fts5Tables) {
    const safeFts = assertSafeIdentifier(ftsTable);
    if (
      ftsTable === "catalog_anime_fts" &&
      tableNameSet.has("catalog_anime") &&
      tableNameSet.has("anime_alias")
    ) {
      lines.push(
        `INSERT INTO "catalog_anime_fts" ("anime_id", "combined_text") SELECT a."id", ${TURSO_FTS5_COMBINED_TEXT_EXPR} FROM "catalog_anime" a;`,
      );
    } else {
      const ftsRows = await client.execute(`SELECT * FROM ${safeFts}`);
      const ftsCols = ftsRows.columns.map(assertSafeIdentifier).join(", ");
      for (const row of ftsRows.rows) {
        const rec = row as Record<string, unknown>;
        const values = ftsRows.columns.map((col, idx) => {
          const val = Object.prototype.hasOwnProperty.call(rec, col)
            ? rec[col]
            : (row as unknown as unknown[])[idx];
          return encodeSqlLiteral(val);
        });
        lines.push(`INSERT INTO ${safeFts} (${ftsCols}) VALUES (${values.join(", ")});`);
      }
    }
    lines.push(``);
  }

  // 4. Indexes
  for (const idx of indexDefs) {
    lines.push(`${idx.sql.replace(/;+\s*$/, "")};`);
  }
  if (indexDefs.length > 0) lines.push(``);

  // 5. Triggers last (so inserts above never double-fire or hit missing objects)
  for (const trg of triggerDefs) {
    lines.push(`${trg.sql.replace(/;+\s*$/, "")};`);
  }
  if (triggerDefs.length > 0) lines.push(``);

  lines.push(`PRAGMA foreign_keys = ON;`);
  lines.push(``);

  const sql = lines.join("\n");
  const sizeBytes = Buffer.byteLength(sql, "utf8");
  const sha256 = sha256String(sql);

  return {
    db: dbName,
    sql,
    sha256,
    sizeBytes,
    tables: tableDefs.map((t) => t.name),
    indexes: indexDefs.map((i) => i.name),
    triggers: triggerDefs.map((t) => t.name),
    fts5Tables,
    sourceRowCounts,
  };
}

/**
 * Restaura um dump SQL real em um banco SQLite/libSQL temporário e isolado,
 * valida `PRAGMA integrity_check`, `_turso_migrations`, tabelas, índices,
 * triggers, FTS5 integrity-check e contagem exata de linhas contra a origem.
 */
export async function restoreAndVerifyDumpInIsolation(input: {
  dbName: ManagedTursoDbName;
  dumpSql: string;
  dumpLocation: string;
  dumpChecksum: string;
  sourceRowCounts: Record<string, number>;
  sourceTables?: readonly string[];
  targetHostname?: string;
  restoreValidationId?: string;
}): Promise<RestoreEvidenceDocument> {
  const restoreValidationId =
    input.restoreValidationId ?? `restore-${input.dbName}-${randomUUID()}`;
  const restoreVerifiedAt = new Date().toISOString();
  const dumpSizeBytes = Buffer.byteLength(input.dumpSql, "utf8");
  const computedChecksum = sha256String(input.dumpSql);
  const errors: string[] = [];

  if (computedChecksum.toLowerCase() !== input.dumpChecksum.trim().toLowerCase()) {
    errors.push(
      `SHA-256 divergente do conteúdo do dump em ${input.dbName} (esperado=${input.dumpChecksum}, calculado=${computedChecksum})`,
    );
  }

  const tempDir = mkdtempSync(join(tmpdir(), `hikari-restore-${input.dbName}-`));
  const tempDbPath = join(tempDir, "isolated-restore.sqlite");
  const isolatedRestoreTarget = `file:${tempDbPath}`;

  let isolatedClient: Client | null = null;
  let sqliteIntegrityCheck = "not_run";
  let migrationsPresent = false;
  let migrationsCount = 0;
  let tables: string[] = [];
  let missingRequiredTables: string[] = [];
  let indexes: string[] = [];
  let missingExpectedIndexes: string[] = [];
  let triggers: string[] = [];
  let missingExpectedTriggers: string[] = [];
  const restoredRowCounts: Record<string, number> = {};
  const fts5Integrity: RestoreEvidenceDocument["fts5Integrity"] = {
    checked: false,
    ok: input.dbName !== "hikari-catalog",
    tablePresent: false,
    rowCount: 0,
  };

  try {
    const { createClient } = await import("@libsql/client/node");
    isolatedClient = createClient({ url: isolatedRestoreTarget }) as unknown as Client;

    await isolatedClient.executeMultiple(input.dumpSql);

    // 1. SQLite physical integrity check
    const integrityRes = await isolatedClient.execute(`PRAGMA integrity_check;`);
    sqliteIntegrityCheck = String(
      (integrityRes.rows[0] as Record<string, unknown> | undefined)?.integrity_check ??
        (integrityRes.rows[0] as unknown as unknown[] | undefined)?.[0] ??
        "",
    ).trim();
    if (sqliteIntegrityCheck.toLowerCase() !== "ok") {
      errors.push(`PRAGMA integrity_check falhou em ${input.dbName}: ${sqliteIntegrityCheck}`);
    }

    // 2. Inspect restored schema objects
    const masterRes = await isolatedClient.execute(
      `SELECT "type", "name" FROM "sqlite_master" WHERE "name" NOT LIKE 'sqlite_%' ORDER BY "type", "name"`,
    );
    const tableSet = new Set<string>();
    const indexSet = new Set<string>();
    const triggerSet = new Set<string>();
    for (const raw of masterRes.rows) {
      const r = raw as Record<string, unknown>;
      const type = String(r.type ?? "");
      const name = String(r.name ?? "");
      if (!name) continue;
      if (type === "table") {
        if (!isFts5ShadowTable(name)) tableSet.add(name);
      } else if (type === "index") {
        indexSet.add(name);
      } else if (type === "trigger") {
        triggerSet.add(name);
      }
    }

    tables = Array.from(tableSet).sort();
    indexes = Array.from(indexSet).sort();
    triggers = Array.from(triggerSet).sort();

    missingRequiredTables = REQUIRED_TABLES_BY_DB[input.dbName].filter(
      (t) => !tableSet.has(t),
    );
    if (missingRequiredTables.length > 0) {
      errors.push(
        `Tabelas obrigatórias ausentes após restauração de ${input.dbName}: ${missingRequiredTables.join(", ")}`,
      );
    }

    const expectedIndexes = buildExpectedIndexesForDb(
      input.dbName,
      new Set(input.sourceTables ?? tables),
    );
    missingExpectedIndexes = expectedIndexes.filter((idx) => !indexSet.has(idx));
    if (missingExpectedIndexes.length > 0) {
      errors.push(
        `Índices esperados ausentes após restauração de ${input.dbName}: ${missingExpectedIndexes.join(", ")}`,
      );
    }

    missingExpectedTriggers = EXPECTED_TRIGGERS_BY_DB[input.dbName].filter(
      (trg) => !triggerSet.has(trg),
    );
    if (missingExpectedTriggers.length > 0) {
      errors.push(
        `Triggers esperados ausentes após restauração de ${input.dbName}: ${missingExpectedTriggers.join(", ")}`,
      );
    }

    // 3. Row counts for every table
    for (const table of tables) {
      const safe = assertSafeIdentifier(table);
      const cntRes = await isolatedClient.execute(`SELECT COUNT(*) AS cnt FROM ${safe}`);
      restoredRowCounts[table] = Number(
        (cntRes.rows[0] as Record<string, unknown> | undefined)?.cnt ?? 0,
      );
    }

    migrationsPresent = tableSet.has("_turso_migrations");
    migrationsCount = migrationsPresent ? (restoredRowCounts._turso_migrations ?? 0) : 0;
    if (!migrationsPresent) {
      errors.push(`_turso_migrations ausente após restauração de ${input.dbName}`);
    }

    // 4. FTS5 validation on hikari-catalog
    if (input.dbName === "hikari-catalog") {
      fts5Integrity.checked = true;
      fts5Integrity.tablePresent = tableSet.has("catalog_anime_fts");
      if (!fts5Integrity.tablePresent) {
        fts5Integrity.ok = false;
        fts5Integrity.error = "catalog_anime_fts ausente após restauração";
        errors.push(fts5Integrity.error);
      } else {
        fts5Integrity.rowCount = restoredRowCounts.catalog_anime_fts ?? 0;
        try {
          await isolatedClient.execute(
            `INSERT INTO "catalog_anime_fts"("catalog_anime_fts") VALUES('integrity-check')`,
          );
          const animeCount = restoredRowCounts.catalog_anime ?? 0;
          if (fts5Integrity.rowCount !== animeCount) {
            fts5Integrity.ok = false;
            fts5Integrity.error = `Contagem FTS5 divergente após restauração (fts=${fts5Integrity.rowCount}, catalog_anime=${animeCount})`;
            errors.push(fts5Integrity.error);
          } else {
            fts5Integrity.ok = true;
          }
        } catch (err) {
          fts5Integrity.ok = false;
          fts5Integrity.error = err instanceof Error ? err.message : String(err);
          errors.push(`FTS5 integrity-check falhou: ${fts5Integrity.error}`);
        }
      }
    }
  } catch (err) {
    errors.push(
      `Falha ao restaurar dump de ${input.dbName} em ambiente isolado: ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    if (isolatedClient) {
      try {
        isolatedClient.close();
      } catch {
        // ignore close error
      }
    }
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup error
    }
  }

  const rowDiff = rowCountsEqual(input.sourceRowCounts, restoredRowCounts);
  if (!rowDiff.equal) {
    errors.push(
      `Contagens de linhas divergentes após restauração de ${input.dbName}: ${rowDiff.diffs.join(", ")}`,
    );
  }

  const integrityVerified =
    errors.length === 0 &&
    migrationsPresent &&
    sqliteIntegrityCheck.toLowerCase() === "ok" &&
    rowDiff.equal &&
    missingRequiredTables.length === 0 &&
    missingExpectedIndexes.length === 0 &&
    missingExpectedTriggers.length === 0 &&
    (input.dbName !== "hikari-catalog" || (fts5Integrity.checked && fts5Integrity.ok));

  return {
    version: 1,
    db: input.dbName,
    ...(input.targetHostname ? { targetHostname: input.targetHostname.toLowerCase() } : {}),
    restoreValidationId,
    restoreVerifiedAt,
    dumpLocation: input.dumpLocation,
    dumpChecksum: computedChecksum,
    dumpSizeBytes,
    isolatedRestoreTarget: "isolated_temp_sqlite",
    sqliteIntegrityCheck,
    migrationsPresent,
    migrationsCount,
    tables,
    missingRequiredTables,
    indexes,
    missingExpectedIndexes,
    triggers,
    missingExpectedTriggers,
    fts5Integrity,
    sourceRowCounts: { ...input.sourceRowCounts },
    restoredRowCounts,
    rowCountsMatch: rowDiff.equal,
    integrityVerified,
    errors,
  };
}

/**
 * Gera os 4 dumps lógicos reais, restaura cada um em SQLite temporário isolado,
 * valida estruturas/FTS5/contagens, grava evidências e só gera o manifesto se todos os 4 passarem.
 */
export async function createAndVerifyFourDbBackups(
  clients: FourDbClients,
  options: {
    outputDir: string;
    batchId?: string;
    targetHostnames: Record<ManagedTursoDbName, string>;
    onLog?: (message: string) => void;
  },
): Promise<FourDbBackupCreationResult> {
  const expectedHostnames = BACKUP_DB_ORDER.map((db) => {
    const hostname = String(options.targetHostnames[db] ?? "").trim().toLowerCase();
    const expectedPrefix = db === "hikari-catalog" ? "hikari-catalog-principal" : db;
    if (!hostname.endsWith(".turso.io") ||
        (hostname !== expectedPrefix && !hostname.startsWith(`${expectedPrefix}-`))) {
      throw new Error(`Hostname de backup inválido para ${db}; nenhum dump será iniciado.`);
    }
    return hostname;
  });
  if (new Set(expectedHostnames).size !== BACKUP_DB_ORDER.length) {
    throw new Error("Os quatro backups precisam usar hostnames Turso distintos; nenhum dump será iniciado.");
  }

  const outputDir = resolve(options.outputDir);
  mkdirSync(outputDir, { recursive: true });

  const createdAt = new Date().toISOString();
  const safeStamp = createdAt.replace(/[:.]/g, "-");
  const batchId = options.batchId ?? `kitsu-backup-${safeStamp}`;
  const log = options.onLog ?? (() => {});

  const clientByDb: Record<ManagedTursoDbName, Client> = {
    "hikari-catalog": clients.catalog,
    "hikari-entities": clients.entities,
    "hikari-episodes": clients.episodes,
    "hikari-public-read": clients.publicRead,
  };

  const entries: PerDbBackupManifestEntry[] = [];
  const evidences: RestoreEvidenceDocument[] = [];
  const errors: string[] = [];

  for (const dbName of BACKUP_DB_ORDER) {
    log(`[backup] exportando dump lógico de ${dbName}...`);
    const dumpFileName = `${batchId}-${dbName}.sql`;
    const evidenceFileName = `${batchId}-${dbName}.restore.json`;
    const dumpAbsPath = join(outputDir, dumpFileName);
    const evidenceAbsPath = join(outputDir, evidenceFileName);

    try {
      const dump = await exportDatabaseLogicalDump(dbName, clientByDb[dbName]);
      writeFileSync(dumpAbsPath, dump.sql, "utf8");
      const actualDumpSha = await sha256File(dumpAbsPath);
      if (actualDumpSha !== dump.sha256) {
        throw new Error(`SHA-256 pós-gravação divergente para ${dumpFileName}`);
      }

      log(`[backup] restaurando ${dbName} em SQLite isolado para verificação...`);
      const evidence = await restoreAndVerifyDumpInIsolation({
        dbName,
        dumpSql: dump.sql,
        dumpLocation: dumpFileName,
        dumpChecksum: actualDumpSha,
        sourceRowCounts: dump.sourceRowCounts,
        sourceTables: dump.tables,
        targetHostname: options.targetHostnames?.[dbName],
        restoreValidationId: `${batchId}-${dbName}`,
      });

      writeFileSync(evidenceAbsPath, JSON.stringify(evidence, null, 2), "utf8");
      const evidenceSha = await sha256File(evidenceAbsPath);
      evidences.push(evidence);

      if (!evidence.integrityVerified) {
        errors.push(...evidence.errors.map((e) => `${dbName}: ${e}`));
        continue;
      }

      entries.push({
        db: dbName,
        ...(options.targetHostnames?.[dbName] ? { targetHostname: options.targetHostnames[dbName]!.toLowerCase() } : {}),
        createdAt,
        location: dumpFileName,
        checksum: actualDumpSha,
        integrityVerified: true,
        restoreEvidenceLocation: evidenceFileName,
        restoreEvidenceChecksum: evidenceSha,
        restoreVerifiedAt: evidence.restoreVerifiedAt,
        restoreValidationId: evidence.restoreValidationId,
        rowCounts: { ...evidence.restoredRowCounts },
        restoreCommandOrProcedure: `turso db shell ${dbName} < ${dumpFileName} (após validar _turso_migrations, índices, triggers, FTS5 e contagens)`,
      });
      log(`[backup] ${dbName} verificado com sucesso (sha256=${actualDumpSha.slice(0, 12)}...).`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(`${dbName}: ${msg}`);
    }
  }

  let manifest: FourDbBackupManifest | null = null;
  let manifestPath: string | null = null;
  const ok = errors.length === 0 && entries.length === BACKUP_DB_ORDER.length;

  if (ok) {
    manifest = {
      version: 1,
      createdAt,
      entries,
      backupCreationProcedure:
        "Dump lógico SQL completo gerado via scripts/backup-kitsu-four-db.ts em modo somente leitura para os 4 bancos.",
      integrityValidationProcedure:
        "SHA-256 recalculado dos 4 dumps + restauração real em SQLite isolado com PRAGMA integrity_check, _turso_migrations, índices, triggers, FTS5 integrity-check e comparação exata de rowCounts.",
      recoveryProcedure:
        "Restaurar cada banco a partir do respectivo dump SQL do manifesto validado e executar validateFourDbConsistency().",
      crossDatabaseConsistencyStrategy:
        "Os 4 backups são capturados no mesmo lote antes de qualquer limpeza ou importação; Public Read é sempre processado por último.",
      partialCommitRecoveryProcedure:
        "Os 4 bancos Turso não possuem atomicidade distribuída. Em caso de falha parcial, fazer rollback do banco falho, não tocar em hikari-public-read e restaurar os bancos já confirmados a partir deste manifesto.",
      publicReadIsolationStrategy:
        "hikari-public-read permanece servindo o último estado íntegro até conclusão e validação dos 3 bancos primários.",
    };
    manifestPath = join(outputDir, `${batchId}-manifest.json`);
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf8");
  }

  const reportPath = join(outputDir, `${batchId}-backup-report.json`);
  writeFileSync(
    reportPath,
    JSON.stringify(
      {
        ok,
        batchId,
        createdAt,
        manifestPath,
        errors,
        evidences,
      },
      null,
      2,
    ),
    "utf8",
  );

  return {
    ok,
    batchId,
    createdAt,
    outputDir,
    manifestPath,
    reportPath,
    manifest,
    evidences,
    errors,
  };
}

/**
 * Valida em disco o manifesto, os SHA-256 reais dos 4 dumps e das 4 evidências,
 * e o CONTEÚDO verificável de cada arquivo de evidência de restauração isolada.
 * Rejeita manifestos inventados, hashes fictícios ou evidências inconsistentes.
 */
export async function verifyManifestAndRestoreEvidenceFiles(
  manifestFilePath: string,
  validateManifestStructure: (
    manifest: FourDbBackupManifest | null | undefined,
  ) => BackupValidationResult,
): Promise<{
  manifest: FourDbBackupManifest | null;
  verification: ManifestFileVerificationResult;
}> {
  const absManifest = resolve(manifestFilePath);
  if (!existsSync(absManifest) || !statSync(absManifest).isFile()) {
    return {
      manifest: null,
      verification: {
        valid: false,
        errors: [`Manifesto de backup não encontrado: ${manifestFilePath}`],
        verifiedDbs: [],
        missingDbs: [...BACKUP_DB_ORDER],
        verifiedEvidenceByDb: {},
      },
    };
  }

  let manifest: FourDbBackupManifest;
  try {
    manifest = JSON.parse(readFileSync(absManifest, "utf8")) as FourDbBackupManifest;
  } catch (err) {
    return {
      manifest: null,
      verification: {
        valid: false,
        errors: [`JSON inválido no manifesto: ${err instanceof Error ? err.message : String(err)}`],
        verifiedDbs: [],
        missingDbs: [...BACKUP_DB_ORDER],
        verifiedEvidenceByDb: {},
      },
    };
  }

  const structureCheck = validateManifestStructure(manifest);
  const errors = [...structureCheck.errors];
  const verifiedDbs: ManagedTursoDbName[] = [];
  const missingDbs = [...structureCheck.missingDbs];
  const verifiedEvidenceByDb: Partial<Record<ManagedTursoDbName, RestoreEvidenceDocument>> = {};

  if (!structureCheck.valid) {
    return {
      manifest,
      verification: {
        valid: false,
        errors,
        verifiedDbs,
        missingDbs,
        verifiedEvidenceByDb,
      },
    };
  }

  const manifestDir = dirname(absManifest);

  for (const dbName of BACKUP_DB_ORDER) {
    const entry = manifest.entries.find((e) => e.db === dbName);
    if (!entry) {
      errors.push(`${dbName}: entrada ausente no manifesto`);
      continue;
    }

    const dumpPath = resolve(manifestDir, entry.location);
    const evidencePath = resolve(manifestDir, entry.restoreEvidenceLocation);
    let dbOk = true;

    if (!existsSync(dumpPath) || !statSync(dumpPath).isFile() || statSync(dumpPath).size <= 0) {
      errors.push(`${dbName}: arquivo de dump ausente ou vazio (${entry.location})`);
      continue;
    }
    const actualDumpSha = await sha256File(dumpPath);
    if (
      !SHA256_HEX_REGEX.test(entry.checksum.trim()) ||
      actualDumpSha.toLowerCase() !== entry.checksum.trim().toLowerCase()
    ) {
      errors.push(`${dbName}: SHA-256 divergente para dump (${entry.location})`);
      dbOk = false;
    }

    if (
      !existsSync(evidencePath) ||
      !statSync(evidencePath).isFile() ||
      statSync(evidencePath).size <= 0
    ) {
      errors.push(
        `${dbName}: evidência de restauração ausente ou vazia (${entry.restoreEvidenceLocation})`,
      );
      continue;
    }
    const actualEvidenceSha = await sha256File(evidencePath);
    if (
      !SHA256_HEX_REGEX.test(entry.restoreEvidenceChecksum.trim()) ||
      actualEvidenceSha.toLowerCase() !== entry.restoreEvidenceChecksum.trim().toLowerCase()
    ) {
      errors.push(
        `${dbName}: SHA-256 divergente para evidência de restauração (${entry.restoreEvidenceLocation})`,
      );
      dbOk = false;
    }

    let evidence: RestoreEvidenceDocument;
    try {
      evidence = JSON.parse(readFileSync(evidencePath, "utf8")) as RestoreEvidenceDocument;
    } catch (err) {
      errors.push(
        `${dbName}: JSON inválido na evidência de restauração (${err instanceof Error ? err.message : String(err)})`,
      );
      continue;
    }

    if (evidence.version !== 1) {
      errors.push(`${dbName}: versão de evidência inválida (${String((evidence as { version?: unknown }).version)})`);
      dbOk = false;
    }
    if (evidence.db !== dbName) {
      errors.push(`${dbName}: evidência refere-se a outro banco (${String(evidence.db)})`);
      dbOk = false;
    }
    const expectedHostnamePrefix = dbName === "hikari-catalog" ? "hikari-catalog-principal" : dbName;
    const targetHostname = String(entry.targetHostname ?? "").toLowerCase();
    if (!targetHostname || (targetHostname !== expectedHostnamePrefix && !targetHostname.startsWith(`${expectedHostnamePrefix}-`)) ||
        evidence.targetHostname?.toLowerCase() !== targetHostname) {
      errors.push(`${dbName}: hostname do backup não identifica o destino esperado ou diverge da evidência.`);
      dbOk = false;
    }
    if (
      typeof evidence.dumpChecksum !== "string" ||
      evidence.dumpChecksum.trim().toLowerCase() !== actualDumpSha.toLowerCase()
    ) {
      errors.push(`${dbName}: dumpChecksum da evidência não corresponde ao SHA-256 real do dump`);
      dbOk = false;
    }
    if (evidence.restoreValidationId !== entry.restoreValidationId) {
      errors.push(`${dbName}: restoreValidationId da evidência diverge do manifesto`);
      dbOk = false;
    }
    if (evidence.restoreVerifiedAt !== entry.restoreVerifiedAt) {
      errors.push(`${dbName}: restoreVerifiedAt da evidência diverge do manifesto`);
      dbOk = false;
    }
    if (evidence.integrityVerified !== true) {
      errors.push(`${dbName}: evidência indica integrityVerified !== true`);
      dbOk = false;
    }
    if (evidence.migrationsPresent !== true) {
      errors.push(`${dbName}: evidência indica _turso_migrations ausente`);
      dbOk = false;
    }
    if (String(evidence.sqliteIntegrityCheck ?? "").trim().toLowerCase() !== "ok") {
      errors.push(`${dbName}: evidência indica PRAGMA integrity_check !== ok`);
      dbOk = false;
    }
    if (evidence.rowCountsMatch !== true) {
      errors.push(`${dbName}: evidência indica divergência de contagem na restauração`);
      dbOk = false;
    }
    if (
      !Array.isArray(evidence.missingRequiredTables) ||
      evidence.missingRequiredTables.length > 0
    ) {
      errors.push(`${dbName}: evidência reporta tabelas obrigatórias ausentes`);
      dbOk = false;
    }
    if (
      !Array.isArray(evidence.missingExpectedIndexes) ||
      evidence.missingExpectedIndexes.length > 0
    ) {
      errors.push(`${dbName}: evidência reporta índices esperados ausentes`);
      dbOk = false;
    }
    if (
      !Array.isArray(evidence.missingExpectedTriggers) ||
      evidence.missingExpectedTriggers.length > 0
    ) {
      errors.push(`${dbName}: evidência reporta triggers esperados ausentes`);
      dbOk = false;
    }
    if (!Array.isArray(evidence.errors) || evidence.errors.length > 0) {
      errors.push(`${dbName}: evidência contém erro(s) de restauração`);
      dbOk = false;
    }

    if (
      !evidence.restoredRowCounts ||
      typeof evidence.restoredRowCounts !== "object" ||
      !evidence.sourceRowCounts ||
      typeof evidence.sourceRowCounts !== "object"
    ) {
      errors.push(`${dbName}: evidência sem sourceRowCounts/restoredRowCounts`);
      dbOk = false;
    } else {
      const manifestDiff = rowCountsEqual(entry.rowCounts, evidence.restoredRowCounts);
      if (!manifestDiff.equal) {
        errors.push(
          `${dbName}: rowCounts do manifesto divergem da evidência (${manifestDiff.diffs.join(", ")})`,
        );
        dbOk = false;
      }
      const sourceDiff = rowCountsEqual(evidence.sourceRowCounts, evidence.restoredRowCounts);
      if (!sourceDiff.equal) {
        errors.push(
          `${dbName}: sourceRowCounts da evidência divergem de restoredRowCounts (${sourceDiff.diffs.join(", ")})`,
        );
        dbOk = false;
      }
    }

    if (dbName === "hikari-catalog") {
      if (
        !evidence.fts5Integrity ||
        evidence.fts5Integrity.checked !== true ||
        evidence.fts5Integrity.tablePresent !== true ||
        evidence.fts5Integrity.ok !== true
      ) {
        errors.push(
          `${dbName}: evidência não comprova integridade da tabela FTS5 (catalog_anime_fts)`,
        );
        dbOk = false;
      }
    }

    if (dbOk) {
      verifiedDbs.push(dbName);
      verifiedEvidenceByDb[dbName] = evidence;
    }
  }

  return {
    manifest,
    verification: {
      valid: errors.length === 0 && verifiedDbs.length === BACKUP_DB_ORDER.length,
      errors,
      verifiedDbs,
      missingDbs,
      verifiedEvidenceByDb,
    },
  };
}

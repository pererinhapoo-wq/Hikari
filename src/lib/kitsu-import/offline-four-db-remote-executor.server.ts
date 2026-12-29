import { createClient, type Client, type InStatement, type InValue } from "@libsql/client/node";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, resolve, sep } from "node:path";
import {
  DEFAULT_BATCH_CONFIG,
  DEFAULT_BUDGET_LIMITS,
  FOUR_DB_TARGET_NAMES,
  FK_SAFE_INSERT_ORDER,
  REAL_EXECUTION_LOCKED_PENDING_AUDIT,
  createCheckpoint,
  loadAndValidateCheckpoint,
  runTableBatchesWithCheckpoint,
  runWithCatalogTriggersSuspendedAndRebuildFts5,
  saveCheckpointAtomic,
  type BatchConfig,
  type Fts5RebuildReport,
  type FourDbLogicalName,
  type OfflineBudgetLimits,
  type OfflineImportCheckpoint,
  type OfflineValidationCounts,
} from "./offline-four-db";
import {
  closeFourDbTursoClients,
  executeTursoBatchAtomically,
  openFourDbTursoClients,
  reconcileTursoBatch,
  validateFourDbTursoTargets,
  type FourDbTursoTargetConfig,
} from "./turso-remote-batch";
import { verifyOfflineStagingArtifact } from "./offline-staging-recovery";

export const DEFAULT_STAGING_MANIFEST_PATH =
  "artifacts/kitsu-offline-four-db-plan/staging-manifest.json";

const TABLE_EXPECTED_COUNT_KEYS: Record<FourDbLogicalName, Record<string, keyof OfflineValidationCounts[keyof OfflineValidationCounts]>> = {
  "hikari-catalog-principal": {
    catalog_anime: "animes",
    anime_alias: "aliases",
    catalog_anime_id_alias: "idAliases",
  } as Record<string, keyof OfflineValidationCounts["catalog"]>,
  "hikari-entities": {
    catalog_character: "characters",
    catalog_studio: "studios",
    catalog_company: "companies",
    catalog_person: "people",
    anime_character: "animeCharacters",
    character_voice_actor: "characterVoiceActors",
    anime_studio: "animeStudios",
    anime_company: "animeCompanies",
    anime_staff: "animeStaff",
  } as Record<string, keyof OfflineValidationCounts["entities"]>,
  "hikari-episodes": {
    catalog_season: "seasons",
    catalog_episode: "episodes",
  } as Record<string, keyof OfflineValidationCounts["episodes"]>,
  "hikari-public-read": {
    public_anime_projection: "publicAnimeProjection",
    public_anime_alias_projection: "publicAnimeAliasProjection",
    public_episode_projection: "publicEpisodeProjection",
  } as Record<string, keyof OfflineValidationCounts["publicRead"]>,
};

export type ExpectedOfflineRowsByTable = Record<string, number>;

export function buildExpectedOfflineRowsByTable(counts: OfflineValidationCounts): ExpectedOfflineRowsByTable {
  const result: ExpectedOfflineRowsByTable = {};
  for (const db of FOUR_DB_TARGET_NAMES) {
    const group = db === "hikari-catalog-principal" ? counts.catalog
      : db === "hikari-entities" ? counts.entities
        : db === "hikari-episodes" ? counts.episodes : counts.publicRead;
    for (const [table, countKey] of Object.entries(TABLE_EXPECTED_COUNT_KEYS[db])) {
      const count = (group as Record<string, unknown>)[countKey as string];
      if (!Number.isSafeInteger(count) || Number(count) < 0) {
        throw new Error(`Contagem esperada inválida no manifesto: ${db}.${table}.`);
      }
      result[`${db}.${table}`] = Number(count);
    }
  }
  return result;
}

export interface OfflineFourDbImportSummary {
  sourceFingerprintSha256: string;
  checkpointRunId: string;
  completed: true;
  tables: Array<{
    db: FourDbLogicalName;
    table: string;
    rows: number;
    pages: number;
    executedBatches: number;
    skippedBatches: number;
    retriesUsed: number;
  }>;
  totals: {
    rows: number;
    pages: number;
    executedBatches: number;
    skippedBatches: number;
    retriesUsed: number;
  };
  fts5: Fts5RebuildReport;
}

export interface RunOfflineFourDbStagingImportOptions {
  sourceDbPaths: Record<FourDbLogicalName, string>;
  remoteClients: Record<FourDbLogicalName, Client>;
  expectedRowsByTable: ExpectedOfflineRowsByTable;
  checkpoint: OfflineImportCheckpoint;
  checkpointPath: string;
  sourceFingerprintSha256: string;
  batchConfig?: BatchConfig;
  budgetLimits?: OfflineBudgetLimits;
  pageSize?: number;
  dependencies?: {
    executeBatch?: (client: Client, batch: InStatement[]) => Promise<void>;
    reconcileBatch?: (client: Client, batch: InStatement[]) => Promise<"committed" | "not_committed" | "unknown">;
    rebuildCatalogFts?: (
      catalogClient: Client,
      bulkLoad: () => Promise<void>,
    ) => Promise<Fts5RebuildReport>;
    openLocalClient?: (path: string) => Client;
  };
}

function quoteIdentifier(value: string): string {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(value)) {
    throw new Error(`Identificador SQL não permitido no staging: ${value}`);
  }
  return `"${value}"`;
}

function toSqliteValue(value: unknown, label: string): InValue {
  if (value === null || typeof value === "string" || typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (value instanceof Uint8Array) return value;
  throw new Error(`Valor SQLite não suportado em ${label}: ${Object.prototype.toString.call(value)}`);
}

function getCountValue(value: unknown, label: string): number {
  const count = typeof value === "bigint" ? Number(value) : Number(value);
  if (!Number.isSafeInteger(count) || count < 0) throw new Error(`COUNT(*) inválido em ${label}.`);
  return count;
}

async function transferOneTableInPages(
  options: RunOfflineFourDbStagingImportOptions,
  db: FourDbLogicalName,
  table: string,
  expectedRows: number,
  pageSize: number,
  batchConfig: BatchConfig,
  budgetLimits: OfflineBudgetLimits,
): Promise<OfflineFourDbImportSummary["tables"][number]> {
  const source = options.dependencies?.openLocalClient?.(options.sourceDbPaths[db]) ??
    createClient({ url: `file:${resolve(options.sourceDbPaths[db])}` });
  let rows = 0;
  let pages = 0;
  let executedBatches = 0;
  let skippedBatches = 0;
  let retriesUsed = 0;

  try {
    const safeTable = quoteIdentifier(table);
    const schema = await source.execute(`PRAGMA table_info(${safeTable})`);
    const columns = schema.rows.map((row) => String(row.name ?? "")).filter(Boolean);
    if (columns.length === 0) throw new Error(`Tabela ausente ou sem colunas no staging: ${db}.${table}.`);
    for (const column of columns) quoteIdentifier(column);

    const countResult = await source.execute(`SELECT COUNT(*) AS count FROM ${safeTable}`);
    const actualExpectedRows = getCountValue(countResult.rows[0]?.count, `${db}.${table}`);
    if (actualExpectedRows !== expectedRows) {
      throw new Error(
        `Contagem do staging diverge do manifesto em ${db}.${table}: ${actualExpectedRows} != ${expectedRows}.`,
      );
    }

    let cursor: InValue | null = null;
    let pageIndex = 0;
    do {
      const pageResult = await source.execute({
        sql: cursor === null
          ? `SELECT rowid AS "__hikari_staging_rowid", * FROM ${safeTable} ORDER BY rowid LIMIT ?`
          : `SELECT rowid AS "__hikari_staging_rowid", * FROM ${safeTable} WHERE rowid > ? ORDER BY rowid LIMIT ?`,
        args: cursor === null ? [pageSize] : [cursor, pageSize],
      });
      const pageRows = pageResult.rows as unknown as Array<Record<string, unknown>>;
      if (pageRows.length === 0) {
        if (pageIndex === 0) {
          const emptyPage = await runTableBatchesWithCheckpoint({
            db,
            table: `${table}#empty`,
            statements: [],
            batchConfig,
            budgetLimits,
            checkpoint: options.checkpoint,
            checkpointPath: options.checkpointPath,
            reconcileBatch: async (batch) =>
              (options.dependencies?.reconcileBatch ?? reconcileTursoBatch)(options.remoteClients[db], batch),
            executeBatch: async (batch) =>
              (options.dependencies?.executeBatch ?? executeTursoBatchAtomically)(options.remoteClients[db], batch),
          });
          executedBatches += emptyPage.executedBatches;
          skippedBatches += emptyPage.skippedBatches;
        }
        break;
      }

      const statements: InStatement[] = pageRows.map((row, rowIndex) => ({
        sql: `INSERT INTO ${safeTable} (${columns.map(quoteIdentifier).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
        args: columns.map((column) => toSqliteValue(row[column], `${db}.${table}[row ${rows + rowIndex}].${column}`)),
      }));

      const lastRowId = pageRows[pageRows.length - 1]?.__hikari_staging_rowid;
      if (typeof lastRowId !== "number" && typeof lastRowId !== "bigint") {
        throw new Error(`rowid inválido no staging em ${db}.${table}.`);
      }
      cursor = toSqliteValue(lastRowId, `${db}.${table}.rowid`);

      const pageExecution = await runTableBatchesWithCheckpoint({
        db,
        table: `${table}#page-${String(pageIndex).padStart(6, "0")}`,
        statements,
        batchConfig,
        budgetLimits,
        checkpoint: options.checkpoint,
        checkpointPath: options.checkpointPath,
        reconcileBatch: async (batch) =>
          (options.dependencies?.reconcileBatch ?? reconcileTursoBatch)(options.remoteClients[db], batch),
        executeBatch: async (batch) =>
          (options.dependencies?.executeBatch ?? executeTursoBatchAtomically)(options.remoteClients[db], batch),
      });

      rows += pageRows.length;
      pages += 1;
      executedBatches += pageExecution.executedBatches;
      skippedBatches += pageExecution.skippedBatches;
      retriesUsed += pageExecution.retriesUsed;
      pageIndex += 1;
    } while (true);

    if (rows !== expectedRows) {
      throw new Error(`Leitura paginada incompleta em ${db}.${table}: ${rows} de ${expectedRows} linhas.`);
    }

    return { db, table, rows, pages, executedBatches, skippedBatches, retriesUsed };
  } finally {
    source.close();
  }
}

/**
 * Core transfer routine. Callers must verify the staging artifact and authorize
 * execution before opening remote clients. Tests inject local SQLite clients.
 */
export async function runOfflineFourDbStagingImport(
  options: RunOfflineFourDbStagingImportOptions,
): Promise<OfflineFourDbImportSummary> {
  if (options.checkpoint.sourceFingerprintSha256 !== options.sourceFingerprintSha256) {
    throw new Error("Checkpoint e staging usam fingerprints de origem diferentes.");
  }
  for (const db of FOUR_DB_TARGET_NAMES) {
    if (!options.sourceDbPaths[db] || !options.remoteClients[db]) {
      throw new Error(`Destino ou staging ausente para ${db}.`);
    }
  }

  const batchConfig = options.batchConfig ?? DEFAULT_BATCH_CONFIG;
  const budgetLimits = options.budgetLimits ?? DEFAULT_BUDGET_LIMITS;
  const pageSize = options.pageSize ?? 1_000;
  if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 5_000) {
    throw new Error("pageSize deve ser um inteiro entre 1 e 5000.");
  }

  const tables: OfflineFourDbImportSummary["tables"] = [];
  const loadAllTables = async () => {
    for (const db of FOUR_DB_TARGET_NAMES) {
      for (const table of FK_SAFE_INSERT_ORDER[db]) {
        const expectedRows = options.expectedRowsByTable[`${db}.${table}`];
        if (!Number.isSafeInteger(expectedRows) || expectedRows < 0) {
          throw new Error(`Contagem esperada ausente para ${db}.${table}; carga interrompida.`);
        }
        tables.push(await transferOneTableInPages(
          options, db, table, expectedRows, pageSize, batchConfig, budgetLimits,
        ));
      }
    }
  };

  const rebuildCatalogFts = options.dependencies?.rebuildCatalogFts ??
    ((client, bulkLoad) => runWithCatalogTriggersSuspendedAndRebuildFts5(client, bulkLoad));

  const fts5 = await rebuildCatalogFts(options.remoteClients["hikari-catalog-principal"], loadAllTables);
  if (options.checkpoint.pendingBatch) {
    throw new Error("Há lote remoto pendente após a carga; conclusão bloqueada.");
  }
  options.checkpoint.state = "completed";
  options.checkpoint.currentTable = null;
  options.checkpoint.targetDb = null;
  options.checkpoint.batchPlanSha256 = null;
  options.checkpoint.updatedAt = new Date().toISOString();
  saveCheckpointAtomic(options.checkpointPath, options.checkpoint);

  const totals = tables.reduce((sum, table) => ({
    rows: sum.rows + table.rows,
    pages: sum.pages + table.pages,
    executedBatches: sum.executedBatches + table.executedBatches,
    skippedBatches: sum.skippedBatches + table.skippedBatches,
    retriesUsed: sum.retriesUsed + table.retriesUsed,
  }), { rows: 0, pages: 0, executedBatches: 0, skippedBatches: 0, retriesUsed: 0 });

  return {
    sourceFingerprintSha256: options.sourceFingerprintSha256,
    checkpointRunId: options.checkpoint.runId,
    completed: true,
    tables,
    totals,
    fts5,
  };
}

interface StagingManifestForExecution {
  sourceFingerprintSha256: string;
  stagingDirectory: string;
  checkpoint: { file: string; runId: string };
  databases: Record<FourDbLogicalName, { file: string }>;
  counts: OfflineValidationCounts;
}

export interface ExecuteVerifiedOfflineStagingOptions {
  artifactRoot: string;
  manifestRelativePath?: string;
  targets: FourDbTursoTargetConfig;
  batchConfig?: BatchConfig;
  budgetLimits?: OfflineBudgetLimits;
}

/** Guarded production entrypoint. It cannot be used while the independent audit lock is active. */
export async function executeVerifiedOfflineStagingToTurso(
  options: ExecuteVerifiedOfflineStagingOptions,
): Promise<OfflineFourDbImportSummary> {
  if (REAL_EXECUTION_LOCKED_PENDING_AUDIT) {
    throw new Error("Execução remota bloqueada: REAL_EXECUTION_LOCKED_PENDING_AUDIT permanece ativa.");
  }

  validateFourDbTursoTargets(options.targets);
  const manifestRelativePath = options.manifestRelativePath ?? DEFAULT_STAGING_MANIFEST_PATH;
  const verification = await verifyOfflineStagingArtifact(options.artifactRoot, manifestRelativePath);
  const artifactRoot = resolve(options.artifactRoot);
  const manifestPath = resolve(artifactRoot, manifestRelativePath);
  if (!manifestPath.startsWith(`${artifactRoot}${sep}`)) {
    throw new Error("Caminho do manifesto fora do artifact root.");
  }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as StagingManifestForExecution;
  if (manifest.sourceFingerprintSha256 !== verification.sourceFingerprintSha256) {
    throw new Error("Fingerprint do staging mudou após a verificação.");
  }

  const manifestDirectory = dirname(manifestPath);
  const stagingDirectory = resolve(manifestDirectory, manifest.stagingDirectory);
  const checkpointPath = resolve(manifestDirectory, manifest.checkpoint.file);
  const isInsideArtifact = (path: string) => path === artifactRoot || path.startsWith(`${artifactRoot}${sep}`);
  if (!isInsideArtifact(stagingDirectory) || !isInsideArtifact(checkpointPath)) {
    throw new Error("Staging ou checkpoint fora do artifact root.");
  }

  const sourceDbPaths = {} as Record<FourDbLogicalName, string>;
  for (const db of FOUR_DB_TARGET_NAMES) {
    sourceDbPaths[db] = resolve(stagingDirectory, manifest.databases[db].file);
    if (!isInsideArtifact(sourceDbPaths[db]) || !existsSync(sourceDbPaths[db])) {
      throw new Error(`Arquivo de staging ausente ou fora do artifact root: ${db}.`);
    }
  }

  const checkpoint = loadAndValidateCheckpoint(checkpointPath, manifest.sourceFingerprintSha256);
  if (!checkpoint || checkpoint.runId !== manifest.checkpoint.runId) {
    throw new Error("Checkpoint não corresponde ao manifesto validado.");
  }

  const remoteClients = openFourDbTursoClients(options.targets);
  try {
    return await runOfflineFourDbStagingImport({
      sourceDbPaths,
      remoteClients,
      expectedRowsByTable: buildExpectedOfflineRowsByTable(manifest.counts),
      checkpoint,
      checkpointPath,
      sourceFingerprintSha256: manifest.sourceFingerprintSha256,
      batchConfig: options.batchConfig,
      budgetLimits: options.budgetLimits,
    });
  } finally {
    await closeFourDbTursoClients(remoteClients);
  }
}

export function readOfflineExecutionJson<T>(path: string): T {
  const absolute = resolve(path);
  if (!existsSync(absolute)) throw new Error(`Arquivo obrigatório ausente: ${absolute}`);
  return JSON.parse(readFileSync(absolute, "utf8")) as T;
}

export function writeOfflineExecutionJson(path: string, value: unknown): void {
  const absolute = resolve(path);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

export function createOfflineExecutionCheckpoint(sourceFingerprintSha256: string, runId?: string): OfflineImportCheckpoint {
  return createCheckpoint(sourceFingerprintSha256, runId);
}

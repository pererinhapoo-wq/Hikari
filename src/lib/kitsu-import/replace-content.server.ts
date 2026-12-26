import type { Client, InStatement, Transaction } from "@libsql/client/web";
import { KITSU_UNRECONSTRUCTABLE_RELATIONS } from "./mapper";
import {
  snapshotPlaybackData,
  type PlaybackSnapshot,
} from "./playback-preservation.server";
import type { MappedAnimeBundle } from "./types";

export type ManagedTursoDbName =
  | "hikari-catalog"
  | "hikari-entities"
  | "hikari-episodes"
  | "hikari-public-read";

/**
 * Ordem segura de reconciliação/publicação: bancos primários primeiro e
 * hikari-public-read SEMPRE por último para nunca expor migração parcial.
 */
export const ALL_MANAGED_TURSO_DBS: readonly ManagedTursoDbName[] = [
  "hikari-catalog",
  "hikari-entities",
  "hikari-episodes",
  "hikari-public-read",
] as const;

export interface FourDbClients {
  catalog: Client;
  entities: Client;
  episodes: Client;
  publicRead: Client;
}

export interface TableClearCount {
  db: ManagedTursoDbName;
  table: string;
  present: boolean;
  rowsBefore: number;
  rowsDeleted: number;
  rowsPreserved: number;
  rowsAfter: number;
  preserved: boolean;
  reason?: string;
}

export type DbCleanupStatus =
  | "dry_run"
  | "committed"
  | "rolled_back"
  | "failed"
  | "not_started"
  | "validation_failed";

export interface PerDbCleanupReport {
  db: ManagedTursoDbName;
  status: DbCleanupStatus;
  transactional: boolean;
  missingRequiredTables: string[];
  totalRowsBefore: number;
  totalRowsDeleted: number;
  totalRowsPreserved: number;
  totalRowsAfter: number;
  error?: string;
  tables: TableClearCount[];
}

export type ReconciliationBucket =
  | "update"
  | "insert"
  | "preserved_hikari_exclusive"
  | "ambiguous"
  | "identifier_conflict"
  | "unreconstructable_relation";

export interface ReconciliationEntry {
  db: ManagedTursoDbName;
  table: string;
  id: string;
  bucket: ReconciliationBucket;
  reason: string;
  matchedBy?: "id" | "kitsuId" | "anilistId" | "malId" | "anime_season_number" | "unique_name";
  existingId?: string;
  candidateIds?: string[];
  conflictingFields?: string[];
}

export interface ReconciliationSummary {
  recordsToUpdate: ReconciliationEntry[];
  recordsNew: ReconciliationEntry[];
  recordsPreservedHikariExclusive: ReconciliationEntry[];
  recordsAmbiguous: ReconciliationEntry[];
  identifierConflicts: ReconciliationEntry[];
  unreconstructableRelations: ReconciliationEntry[];
  counts: {
    toUpdate: number;
    newRecords: number;
    preservedHikariExclusive: number;
    ambiguous: number;
    identifierConflicts: number;
    unreconstructableRelations: number;
  };
}

export interface PerDbBackupManifestEntry {
  db: ManagedTursoDbName;
  createdAt: string;
  location: string;
  /** SHA-256 hex (64 caracteres) verificável do backup/dump do banco. */
  checksum: string;
  integrityVerified: boolean;
  /** Evidência exportada da restauração de teste do dump em ambiente isolado. */
  restoreEvidenceLocation: string;
  restoreEvidenceChecksum: string;
  restoreVerifiedAt: string;
  restoreValidationId: string;
  rowCounts: Record<string, number>;
  restoreCommandOrProcedure: string;
}

export interface FourDbBackupManifest {
  version: 1;
  createdAt: string;
  entries: PerDbBackupManifestEntry[];
  backupCreationProcedure: string;
  integrityValidationProcedure: string;
  recoveryProcedure: string;
  crossDatabaseConsistencyStrategy: string;
  partialCommitRecoveryProcedure: string;
  publicReadIsolationStrategy: string;
}

export interface BackupValidationResult {
  valid: boolean;
  errors: string[];
  verifiedDbs: ManagedTursoDbName[];
  missingDbs: ManagedTursoDbName[];
}

export interface BackupAndRecoveryPlan {
  requiredDatabases: ManagedTursoDbName[];
  crossDatabaseAtomicitySupported: false;
  note: string;
  steps: {
    backupCreation: string[];
    integrityValidation: string[];
    perDbRestoration: Record<ManagedTursoDbName, string>;
    crossDatabaseConsistency: string[];
    partialCommitRecovery: string[];
    publicReadProtection: string[];
  };
}

export class TransactionRequiredError extends Error {
  public readonly missingTransactionDbs: ManagedTursoDbName[];

  constructor(missingTransactionDbs: ManagedTursoDbName[]) {
    super(
      `Execução bloqueada: suporte real a transação (client.transaction) ausente em: ${missingTransactionDbs.join(", ")}. Nenhum fallback direto é permitido.`,
    );
    this.name = "TransactionRequiredError";
    this.missingTransactionDbs = missingTransactionDbs;
  }
}

export class BackupRequiredError extends Error {
  public readonly validationErrors: string[];

  constructor(validationErrors: string[]) {
    super(
      `Execução bloqueada: backup verificável dos quatro bancos ausente ou inválido (${validationErrors.join("; ")}).`,
    );
    this.name = "BackupRequiredError";
    this.validationErrors = validationErrors;
  }
}

export class ReconciliationConflictError extends Error {
  public readonly conflicts: ReconciliationEntry[];
  public readonly ambiguous: ReconciliationEntry[];

  constructor(
    conflicts: ReconciliationEntry[],
    ambiguous: ReconciliationEntry[],
  ) {
    super(
      `Execução bloqueada: reconciliação detectou ${conflicts.length} conflito(s) de identificador e ${ambiguous.length} correspondência(s) ambígua(s). Nenhum registro foi alterado.`,
    );
    this.name = "ReconciliationConflictError";
    this.conflicts = conflicts;
    this.ambiguous = ambiguous;
  }
}

export interface ReplaceContentOptions {
  /** DRY-RUN é SEMPRE o padrão. */
  dryRun?: boolean;
  /** Confirmação explícita obrigatória para dryRun=false. */
  confirm?: boolean;
  /** Frase de confirmação obrigatória: "FOUR_DBS". */
  targetConfirm?: string;
  /** Lista opcional de bancos alvo. Se fornecida, não pode ser vazia nem conter nomes inválidos. */
  only?: ManagedTursoDbName[];
  /** Por padrão preserva 100% de episode_sources e metadados de episódios/temporadas. */
  preservePlaybackSources?: boolean;
  /** Mantido por compatibilidade; tabelas legadas nunca são dropadas nem limpas sem prova inequívoca. */
  clearLegacyCatalogEntities?: boolean;
  /** Mantido por compatibilidade; turso_sync_state não é apagado em modo reconciliação segura. */
  clearSyncState?: boolean;
  /** Bundles Kitsu opcionais para computar o plano exato de reconciliação (sempre não destrutivo). */
  incomingBundles?: MappedAnimeBundle[];
  /** Manifesto obrigatório de backup validado dos quatro bancos para dryRun=false. */
  backupManifest?: FourDbBackupManifest | null;
  /** true somente após o CLI recalcular os hashes dos dumps e evidências de restauração. */
  backupFilesVerified?: boolean;
  /** Hook opcional antes de reconciliar uma tabela dentro da transação. */
  onBeforeDeleteTable?: (
    db: ManagedTursoDbName,
    table: string,
  ) => Promise<void> | void;
  /** Alias explícito para testes de falha/rollback durante reconciliação. */
  onBeforeReconcileTable?: (
    db: ManagedTursoDbName,
    table: string,
  ) => Promise<void> | void;
  /** Hook opcional antes do commit de cada banco (útil para testes de falha parcial). */
  onBeforeCommit?: (db: ManagedTursoDbName) => Promise<void> | void;
}

export interface ReplaceContentReport {
  mode: "DRY_RUN" | "EXECUTE";
  strategy: "safe_reconciliation";
  startedAt: string;
  finishedAt: string;
  /** Quatro transações individuais por banco NÃO formam uma transação distribuída ACID. */
  crossDatabaseAtomicity: false;
  crossDatabaseAtomicityNote: string;
  haltedOnError: boolean;
  error?: string;
  preservedStructures: string[];
  playbackSnapshot: PlaybackSnapshot | null;
  reconciliation: ReconciliationSummary;
  backupAndRecoveryPlan: BackupAndRecoveryPlan;
  backupValidation: BackupValidationResult;
  dbReports: PerDbCleanupReport[];
  tables: TableClearCount[];
  totalRowsBefore: number;
  totalRowsDeleted: number;
  totalRowsPreserved: number;
  totalRowsAfter: number;
}

const LEGACY_CATALOG_ENTITY_TABLES_ORDER = [
  "character_voice_actor",
  "anime_character",
  "anime_studio",
  "anime_company",
  "anime_staff",
  "catalog_character",
  "catalog_person",
  "catalog_studio",
  "catalog_company",
] as const;

const REQUIRED_SCHEMA_TABLES: Record<ManagedTursoDbName, readonly string[]> = {
  "hikari-public-read": [
    "_turso_migrations",
    "public_anime_projection",
    "public_episode_projection",
    "public_anime_alias_projection",
  ],
  "hikari-episodes": [
    "_turso_migrations",
    "catalog_season",
    "catalog_episode",
    "episode_sources",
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
  "hikari-catalog": [
    "_turso_migrations",
    "catalog_anime",
    "anime_alias",
    "catalog_anime_id_alias",
  ],
};

const RECONCILIATION_TABLES_BY_DB: Record<ManagedTursoDbName, readonly string[]> = {
  "hikari-catalog": [
    "catalog_anime",
    "anime_alias",
    "catalog_anime_id_alias",
  ],
  "hikari-entities": [
    "catalog_character",
    "catalog_person",
    "catalog_studio",
    "catalog_company",
    "anime_character",
    "character_voice_actor",
    "anime_studio",
    "anime_company",
    "anime_staff",
  ],
  "hikari-episodes": [
    "catalog_season",
    "catalog_episode",
    "episode_sources",
  ],
  "hikari-public-read": [
    "public_anime_projection",
    "public_episode_projection",
    "public_anime_alias_projection",
  ],
};

const VALID_DB_SET = new Set<string>(ALL_MANAGED_TURSO_DBS);
const SHA256_HEX_REGEX = /^[a-f0-9]{64}$/i;

const READ_ONLY_WRITE_KEYWORDS_REGEX =
  /\b(?:INSERT|UPDATE|DELETE|REPLACE|DROP|ALTER|TRUNCATE|CREATE|ATTACH|DETACH|VACUUM|REINDEX|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|ANALYZE|GRANT|REVOKE|MERGE)\b/i;
const READ_ONLY_ALLOWED_STMT_REGEX =
  /^(?:SELECT\b|WITH\s+(?:RECURSIVE\s+)?[a-zA-Z0-9_"`\[\]]+\s+AS\s*\(|PRAGMA\s+(?:table_info|index_list|index_info)\s*\()/i;

function assertReadOnlyQueryForDryRun(sql: string): void {
  const cleaned = sql
    .replace(/--[^\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/'(?:''|[^'])*'/g, " '' ")
    .trim();
  const single = cleaned.replace(/;\s*$/, "").trim();
  const noIdents = single.replace(/"(?:""|[^"])*"/g, " _ident_ ");
  if (
    !single ||
    single.includes(";") ||
    !READ_ONLY_ALLOWED_STMT_REGEX.test(single) ||
    READ_ONLY_WRITE_KEYWORDS_REGEX.test(noIdents)
  ) {
    throw new Error(
      `DRY-RUN bloqueou operação SQL não permitida (${single.split(/\s+/)[0] ?? "SQL"}).`,
    );
  }
}

function wrapReadOnlyForDryRun(client: Client): Client {
  return {
    get closed() {
      return client.closed;
    },
    get protocol() {
      return client.protocol;
    },
    execute: (stmt: InStatement) => {
      const sql = typeof stmt === "string" ? stmt : stmt.sql;
      assertReadOnlyQueryForDryRun(sql);
      return client.execute(stmt);
    },
    executeMultiple: () => {
      throw new Error("DRY-RUN bloqueou EXECUTE_MULTIPLE.");
    },
    batch: () => {
      throw new Error("DRY-RUN bloqueou BATCH.");
    },
    transaction: () => {
      throw new Error("DRY-RUN bloqueou TRANSACTION.");
    },
    close: () => client.close(),
  } as unknown as Client;
}

export function buildFourDbBackupAndRecoveryPlan(): BackupAndRecoveryPlan {
  return {
    requiredDatabases: [...ALL_MANAGED_TURSO_DBS],
    crossDatabaseAtomicitySupported: false,
    note: "Os quatro bancos Turso são instâncias libSQL independentes. Quatro transações individuais garantem atomicidade apenas dentro de cada banco, NÃO atomicidade distribuída entre os quatro bancos.",
    steps: {
      backupCreation: [
        "1. Ativar janela de manutenção somente leitura para evitar escritas concorrentes durante o snapshot dos 4 bancos.",
        "2. Gerar backup consistente/dump lógico completo de cada banco separado: hikari-catalog, hikari-entities, hikari-episodes e hikari-public-read (ex.: `turso db shell <db> .dump > <db>-<timestamp>.sql` ou snapshot PITR nativo do Turso).",
        "3. Calcular SHA-256 de cada arquivo de backup e registrar contagem de linhas por tabela e timestamp ISO em um manifesto JSON.",
        "4. Capturar e validar também o snapshot de reprodução (`episode_sources`, `catalog_episode` com URLs/áudio/aberturas/badges/player ID).",
      ],
      integrityValidation: [
        "1. Verificar existência e tamanho > 0 dos 4 arquivos de backup.",
        "2. Recalcular e confirmar o digest SHA-256 de cada backup contra o manifesto.",
        "3. Restaurar os 4 dumps em bancos temporários/em memória de verificação e confirmar: presença de `_turso_migrations`, tabelas obrigatórias, índices, triggers, FTS5 e contagem exata de linhas idêntica à produção.",
        "4. Marcar `integrityVerified: true` no manifesto SOMENTE após a validação real concluir sem divergências.",
      ],
      perDbRestoration: {
        "hikari-catalog":
          "Restaurar dump/snapshot verificado em `hikari-catalog` e validar `_turso_migrations`, `catalog_anime`, `anime_alias`, `catalog_anime_id_alias`, `catalog_anime_fts` e triggers.",
        "hikari-entities":
          "Restaurar dump/snapshot verificado em `hikari-entities` e validar `_turso_migrations`, todas as 9 tabelas de entidades/vínculos e contagens.",
        "hikari-episodes":
          "Restaurar dump/snapshot verificado em `hikari-episodes` e validar `_turso_migrations`, `catalog_season`, `catalog_episode` e integralidade de `episode_sources`.",
        "hikari-public-read":
          "Restaurar dump/snapshot verificado em `hikari-public-read` OU reconstruir somente após os 3 bancos primários estarem consistentes e validados.",
      },
      crossDatabaseConsistency: [
        "1. Executar todas as reconciliações primeiro nos bancos primários (`hikari-catalog` → `hikari-entities` → `hikari-episodes`) e deixar `hikari-public-read` sempre por último.",
        "2. Bloquear execução se qualquer banco primário tiver conflitos de identificadores, correspondências ambíguas, paginação Kitsu incompleta ou cliente sem suporte a transação.",
        "3. Manter um único identificador de lote/manifesto vinculando os 4 backups ao mesmo ponto no tempo.",
      ],
      partialCommitRecovery: [
        "1. Se um banco falhar durante a transação, executar rollback imediato daquele banco e interromper a sequência sem tocar nos próximos bancos.",
        "2. Se bancos anteriores já tiverem feito commit e um banco posterior falhar: NÃO publicar/reconciliar `hikari-public-read`.",
        "3. Restaurar os bancos já confirmados a partir do manifesto de backup verificado do mesmo lote para retornar os quatro bancos ao estado consistente anterior.",
        "4. Reexecutar validação de consistência entre os 4 bancos antes de reabrir escritas.",
      ],
      publicReadProtection: [
        "1. `hikari-public-read` nunca é atualizado nem reconstruído quando há pendência, conflito, erro, paginação truncada ou falha em qualquer banco primário.",
        "2. Durante a janela de reconciliação, `hikari-public-read` continua servindo o último estado íntegro previamente confirmado.",
        "3. A promoção de `hikari-public-read` só ocorre após confirmação de commit dos bancos primários e validação completa pós-reconciliação.",
      ],
    },
  };
}

export function validateFourDbBackupManifest(
  manifest: FourDbBackupManifest | null | undefined,
  requiredDbs: readonly ManagedTursoDbName[] = ALL_MANAGED_TURSO_DBS,
): BackupValidationResult {
  const errors: string[] = [];
  const verifiedDbs: ManagedTursoDbName[] = [];
  const missingDbs: ManagedTursoDbName[] = [];

  if (!manifest || typeof manifest !== "object") {
    return {
      valid: false,
      errors: ["manifesto de backup não fornecido"],
      verifiedDbs: [],
      missingDbs: [...requiredDbs],
    };
  }

  if (manifest.version !== 1) {
    errors.push(`versão de manifesto inválida: ${String((manifest as { version?: unknown }).version)}`);
  }
  if (!manifest.createdAt || Number.isNaN(Date.parse(manifest.createdAt))) {
    errors.push("createdAt ausente ou inválido no manifesto");
  }
  for (const field of [
    "backupCreationProcedure",
    "integrityValidationProcedure",
    "recoveryProcedure",
    "crossDatabaseConsistencyStrategy",
    "partialCommitRecoveryProcedure",
    "publicReadIsolationStrategy",
  ] as const) {
    if (typeof manifest[field] !== "string" || manifest[field].trim().length === 0) {
      errors.push(`campo obrigatório do plano de recuperação ausente: ${field}`);
    }
  }

  const entries = Array.isArray(manifest.entries) ? manifest.entries : [];
  const entryByDb = new Map<ManagedTursoDbName, PerDbBackupManifestEntry>();
  for (const entry of entries) {
    if (entry?.db && VALID_DB_SET.has(entry.db)) {
      if (entryByDb.has(entry.db)) {
        errors.push(`entrada de backup duplicada para ${entry.db}`);
      } else {
        entryByDb.set(entry.db, entry);
      }
    } else {
      errors.push(`entrada de backup com banco inválido: ${String(entry?.db ?? "ausente")}`);
    }
  }
  if (entries.length !== ALL_MANAGED_TURSO_DBS.length) {
    errors.push(`manifesto deve conter exatamente 4 entradas de banco (recebido: ${entries.length})`);
  }

  // Exige sempre backup dos 4 bancos para evitar inconsistência entre eles.
  const allFourRequired: readonly ManagedTursoDbName[] = ALL_MANAGED_TURSO_DBS;
  const checkSet = new Set<ManagedTursoDbName>([...allFourRequired, ...requiredDbs]);
  for (const dbName of checkSet) {
    const entry = entryByDb.get(dbName);
    if (!entry) {
      missingDbs.push(dbName);
      errors.push(`backup ausente para ${dbName}`);
      continue;
    }
    let entryOk = true;
    if (!entry.createdAt || Number.isNaN(Date.parse(entry.createdAt))) {
      errors.push(`${dbName}: createdAt inválido`);
      entryOk = false;
    }
    if (!entry.location || entry.location.trim().length === 0) {
      errors.push(`${dbName}: location de backup ausente`);
      entryOk = false;
    }
    if (!entry.checksum || !SHA256_HEX_REGEX.test(entry.checksum.trim())) {
      errors.push(`${dbName}: checksum SHA-256 inválido ou ausente`);
      entryOk = false;
    }
    if (entry.integrityVerified !== true) {
      errors.push(`${dbName}: integridade do backup não verificada (integrityVerified !== true)`);
      entryOk = false;
    }
    if (!entry.restoreEvidenceLocation || entry.restoreEvidenceLocation.trim().length === 0) {
      errors.push(`${dbName}: evidência de restauração ausente`);
      entryOk = false;
    }
    if (!entry.restoreEvidenceChecksum || !SHA256_HEX_REGEX.test(entry.restoreEvidenceChecksum.trim())) {
      errors.push(`${dbName}: checksum SHA-256 da evidência de restauração inválido`);
      entryOk = false;
    }
    if (!entry.restoreVerifiedAt || Number.isNaN(Date.parse(entry.restoreVerifiedAt))) {
      errors.push(`${dbName}: restoreVerifiedAt ausente ou inválido`);
      entryOk = false;
    }
    if (!entry.restoreValidationId || entry.restoreValidationId.trim().length === 0) {
      errors.push(`${dbName}: restoreValidationId ausente`);
      entryOk = false;
    }
    if (!entry.rowCounts || typeof entry.rowCounts !== "object" || Object.keys(entry.rowCounts).length === 0) {
      errors.push(`${dbName}: rowCounts ausente`);
      entryOk = false;
    } else {
      for (const [tbl, cnt] of Object.entries(entry.rowCounts)) {
        if (!Number.isSafeInteger(cnt) || cnt < 0) {
          errors.push(`${dbName}: contagem inválida em rowCounts.${tbl}`);
          entryOk = false;
        }
      }
    }
    if (
      !entry.restoreCommandOrProcedure ||
      entry.restoreCommandOrProcedure.trim().length === 0
    ) {
      errors.push(`${dbName}: procedimento de restauração ausente`);
      entryOk = false;
    }
    if (entryOk) {
      verifiedDbs.push(dbName);
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    verifiedDbs,
    missingDbs,
  };
}

export function parseAndValidateTargetDbs(rawList?: readonly string[]): ManagedTursoDbName[] {
  if (rawList === undefined) {
    return [...ALL_MANAGED_TURSO_DBS];
  }
  if (rawList.length === 0) {
    throw new Error(
      `Destino inválido: --only não pode ser vazio. Valores válidos: ${ALL_MANAGED_TURSO_DBS.join(", ")}.`,
    );
  }
  const unique: ManagedTursoDbName[] = [];
  for (const item of rawList) {
    const clean = String(item ?? "").trim();
    if (!clean || !VALID_DB_SET.has(clean)) {
      throw new Error(
        `Destino inválido: "${clean}". Valores válidos: ${ALL_MANAGED_TURSO_DBS.join(", ")}.`,
      );
    }
    if (!unique.includes(clean as ManagedTursoDbName)) {
      unique.push(clean as ManagedTursoDbName);
    }
  }
  // Garante sempre hikari-public-read por último
  return unique.sort((a, b) => {
    if (a === "hikari-public-read") return 1;
    if (b === "hikari-public-read") return -1;
    return ALL_MANAGED_TURSO_DBS.indexOf(a) - ALL_MANAGED_TURSO_DBS.indexOf(b);
  });
}

function assertSafeIdentifier(table: string): string {
  if (!/^[a-zA-Z0-9_]+$/.test(table)) {
    throw new Error(`Identificador de tabela inválido: "${table}"`);
  }
  return `"${table}"`;
}

type SqlExecutor = Pick<Client, "execute"> | Pick<Transaction, "execute">;

async function listExistingTables(exec: SqlExecutor): Promise<Set<string>> {
  const result = await exec.execute(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
  );
  return new Set(
    result.rows.map((row) => String((row as Record<string, unknown>).name ?? "")),
  );
}

async function countTableRows(exec: SqlExecutor, table: string): Promise<number> {
  const safe = assertSafeIdentifier(table);
  const res = await exec.execute(`SELECT COUNT(*) AS cnt FROM ${safe}`);
  return Number((res.rows[0] as Record<string, unknown> | undefined)?.cnt ?? 0);
}

function nonEmpty(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function positiveInt(value: unknown): number | null {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function emptyReconciliationSummary(): ReconciliationSummary {
  return {
    recordsToUpdate: [],
    recordsNew: [],
    recordsPreservedHikariExclusive: [],
    recordsAmbiguous: [],
    identifierConflicts: [],
    unreconstructableRelations: [],
    counts: {
      toUpdate: 0,
      newRecords: 0,
      preservedHikariExclusive: 0,
      ambiguous: 0,
      identifierConflicts: 0,
      unreconstructableRelations: 0,
    },
  };
}

function finalizeReconciliationSummary(summary: ReconciliationSummary): ReconciliationSummary {
  summary.counts = {
    toUpdate: summary.recordsToUpdate.length,
    newRecords: summary.recordsNew.length,
    preservedHikariExclusive: summary.recordsPreservedHikariExclusive.length,
    ambiguous: summary.recordsAmbiguous.length,
    identifierConflicts: summary.identifierConflicts.length,
    unreconstructableRelations: summary.unreconstructableRelations.length,
  };
  return summary;
}

interface CatalogAnimeMatchResult {
  status: "new" | "update" | "ambiguous" | "conflict";
  existingRow?: Record<string, unknown>;
  matchedBy?: ReconciliationEntry["matchedBy"];
  candidateIds?: string[];
  reason: string;
}

function matchIncomingAnime(
  incoming: MappedAnimeBundle["anime"],
  existingRows: Record<string, unknown>[],
  byId: Map<string, Record<string, unknown>>,
  byKitsuId: Map<number, Record<string, unknown>[]>,
  byMalId: Map<number, Record<string, unknown>[]>,
  byAnilistId: Map<number, Record<string, unknown>[]>,
): CatalogAnimeMatchResult {
  void existingRows;
  const exactIdRow = byId.get(incoming.id);
  const kitsuMatches = byKitsuId.get(incoming.kitsuId) ?? [];
  const malMatches = incoming.malId ? (byMalId.get(incoming.malId) ?? []) : [];
  const anilistMatches = incoming.anilistId ? (byAnilistId.get(incoming.anilistId) ?? []) : [];

  // Conflito: mesmo ID existente já pertence a outro kitsuId
  if (exactIdRow) {
    const existingKitsuId = positiveInt(exactIdRow.kitsuId);
    if (existingKitsuId !== null && existingKitsuId !== incoming.kitsuId) {
      return {
        status: "conflict",
        existingRow: exactIdRow,
        matchedBy: "id",
        candidateIds: [String(exactIdRow.id)],
        reason: `id_conflict: "${incoming.id}" já está vinculado a kitsuId=${existingKitsuId} (recebido kitsuId=${incoming.kitsuId})`,
      };
    }
  }

  // Conflito/ambiguidade: kitsuId corresponde a mais de um registro existente
  if (kitsuMatches.length > 1) {
    return {
      status: "ambiguous",
      matchedBy: "kitsuId",
      candidateIds: kitsuMatches.map((r) => String(r.id)),
      reason: `kitsuId=${incoming.kitsuId} corresponde a múltiplos registros existentes`,
    };
  }

  const matchedIds = new Set<string>();
  for (const r of [
    ...(exactIdRow ? [exactIdRow] : []),
    ...kitsuMatches,
    ...malMatches,
    ...anilistMatches,
  ]) {
    const id = String(r.id ?? "");
    if (id) matchedIds.add(id);
  }

  // Conflito: IDs confiáveis distintos (kitsuId / malId / anilistId / id) apontam para animes diferentes!
  if (matchedIds.size > 1) {
    return {
      status: "conflict",
      candidateIds: Array.from(matchedIds),
      reason: `identificadores_conflitantes para kitsuId=${incoming.kitsuId} apontam para múltiplos animes distintos (${Array.from(matchedIds).join(", ")})`,
    };
  }

  if (kitsuMatches.length === 1) {
    const existing = kitsuMatches[0]!;
    const existingMal = positiveInt(existing.malId);
    const existingAnilist = positiveInt(existing.anilistId);
    if (
      (incoming.malId && existingMal && existingMal !== incoming.malId) ||
      (incoming.anilistId && existingAnilist && existingAnilist !== incoming.anilistId)
    ) {
      return {
        status: "conflict",
        existingRow: existing,
        matchedBy: "kitsuId",
        candidateIds: [String(existing.id)],
        reason: `external_id_conflict em "${String(existing.id)}" (malId ${existingMal ?? "null"} vs ${incoming.malId ?? "null"}, anilistId ${existingAnilist ?? "null"} vs ${incoming.anilistId ?? "null"})`,
      };
    }
    return {
      status: "update",
      existingRow: existing,
      matchedBy: existing.id === incoming.id ? "id" : "kitsuId",
      reason: "correspondencia_inequivoca_por_identificador_confiavel",
    };
  }

  if (exactIdRow) {
    return {
      status: "update",
      existingRow: exactIdRow,
      matchedBy: "id",
      reason: "correspondencia_por_id_sem_conflito",
    };
  }

  if (malMatches.length > 1 || anilistMatches.length > 1) {
    return {
      status: "ambiguous",
      candidateIds: Array.from(matchedIds),
      reason: `multiplas_correspondencias_por_identificador_externo_para_kitsuId=${incoming.kitsuId}`,
    };
  }

  if (malMatches.length === 1) {
    const existing = malMatches[0]!;
    const existingKitsu = positiveInt(existing.kitsuId);
    if (existingKitsu !== null && existingKitsu !== incoming.kitsuId) {
      return {
        status: "conflict",
        existingRow: existing,
        matchedBy: "malId",
        candidateIds: [String(existing.id)],
        reason: `malId=${incoming.malId} já pertence a kitsuId=${existingKitsu} (recebido kitsuId=${incoming.kitsuId})`,
      };
    }
    return {
      status: "update",
      existingRow: existing,
      matchedBy: "malId",
      reason: "correspondencia_inequivoca_por_malId",
    };
  }

  if (anilistMatches.length === 1) {
    const existing = anilistMatches[0]!;
    const existingKitsu = positiveInt(existing.kitsuId);
    if (existingKitsu !== null && existingKitsu !== incoming.kitsuId) {
      return {
        status: "conflict",
        existingRow: existing,
        matchedBy: "anilistId",
        candidateIds: [String(existing.id)],
        reason: `anilistId=${incoming.anilistId} já pertence a kitsuId=${existingKitsu} (recebido kitsuId=${incoming.kitsuId})`,
      };
    }
    return {
      status: "update",
      existingRow: existing,
      matchedBy: "anilistId",
      reason: "correspondencia_inequivoca_por_anilistId",
    };
  }

  return {
    status: "new",
    reason: "novo_registro_kitsu",
  };
}

interface BuiltReconciliationPlan {
  summary: ReconciliationSummary;
  statementsByDb: Map<ManagedTursoDbName, InStatement[]>;
}

/**
 * Constrói o plano completo de reconciliação NÃO DESTRUTIVA comparando o estado
 * atual dos bancos com `incomingBundles` (quando fornecidos).
 * - NUNCA remove registros exclusivos do Hikari.
 * - NUNCA associa registros apenas por semelhança de título.
 * - NUNCA sobrescreve campos preenchidos do Hikari com null/vazio do Kitsu.
 * - Preserva IDs existentes quando há correspondência inequívoca sem conflito.
 */
async function buildSafeReconciliationPlan(
  targetDbs: readonly ManagedTursoDbName[],
  clientByDb: Record<ManagedTursoDbName, Client | undefined>,
  existingTablesByDb: Map<ManagedTursoDbName, Set<string>>,
  incomingBundles: readonly MappedAnimeBundle[] | undefined,
): Promise<BuiltReconciliationPlan> {
  const summary = emptyReconciliationSummary();
  const statementsByDb = new Map<ManagedTursoDbName, InStatement[]>();
  const nowIso = new Date().toISOString();
  const bundles = incomingBundles ?? [];
  const hasIncomingBundles = bundles.length > 0;

  for (const rel of KITSU_UNRECONSTRUCTABLE_RELATIONS) {
    summary.unreconstructableRelations.push({
      db: "hikari-catalog",
      table: "unreconstructable_schema_relation",
      id: rel,
      bucket: "unreconstructable_relation",
      reason: "relacao_ou_dado_nao_disponivel_no_kitsu_sera_preservado",
    });
  }

  const matchedAnimeIdMap = new Map<string, string>(); // incomingBundle.anime.id -> targetAnimeId (preserva ID existente!)

  // === hikari-catalog ===
  if (targetDbs.includes("hikari-catalog") && clientByDb["hikari-catalog"]) {
    const client = clientByDb["hikari-catalog"]!;
    const existingTables = existingTablesByDb.get("hikari-catalog")!;
    const stmts: InStatement[] = [];

    const existingAnimeRes = await client.execute(
      `SELECT "id", "title", "anilistId", "malId", "kitsuId", "titleRomaji", "titleEnglish", "titleNative", "cover", "banner", "synopsis", "format", "status", "episodesCount", "year", "season", "genres", "trailerId", "hidden", "score", "popularity" FROM "catalog_anime"`,
    );
    const existingAnimeRows = existingAnimeRes.rows as unknown as Record<string, unknown>[];
    const byId = new Map<string, Record<string, unknown>>();
    const byKitsuId = new Map<number, Record<string, unknown>[]>();
    const byMalId = new Map<number, Record<string, unknown>[]>();
    const byAnilistId = new Map<number, Record<string, unknown>[]>();

    for (const row of existingAnimeRows) {
      const id = String(row.id ?? "");
      if (id) byId.set(id, row);
      const kid = positiveInt(row.kitsuId);
      if (kid) byKitsuId.set(kid, [...(byKitsuId.get(kid) ?? []), row]);
      const mid = positiveInt(row.malId);
      if (mid) byMalId.set(mid, [...(byMalId.get(mid) ?? []), row]);
      const aid = positiveInt(row.anilistId);
      if (aid) byAnilistId.set(aid, [...(byAnilistId.get(aid) ?? []), row]);
    }

    const matchedExistingAnimeIds = new Set<string>();
    const incomingAliasKeys = new Set<string>();
    const incomingIdAliasKeys = new Set<string>();

    for (const bundle of bundles) {
      const a = bundle.anime;
      const match = matchIncomingAnime(a, existingAnimeRows, byId, byKitsuId, byMalId, byAnilistId);

      if (match.status === "conflict") {
        summary.identifierConflicts.push({
          db: "hikari-catalog",
          table: "catalog_anime",
          id: a.id,
          bucket: "identifier_conflict",
          reason: match.reason,
          ...(match.matchedBy ? { matchedBy: match.matchedBy } : {}),
          ...(match.candidateIds ? { candidateIds: match.candidateIds } : {}),
        });
        continue;
      }

      if (match.status === "ambiguous") {
        summary.recordsAmbiguous.push({
          db: "hikari-catalog",
          table: "catalog_anime",
          id: a.id,
          bucket: "ambiguous",
          reason: match.reason,
          ...(match.matchedBy ? { matchedBy: match.matchedBy } : {}),
          ...(match.candidateIds ? { candidateIds: match.candidateIds } : {}),
        });
        continue;
      }

      const targetAnimeId = match.existingRow ? String(match.existingRow.id) : a.id;
      matchedAnimeIdMap.set(a.id, targetAnimeId);
      if (match.existingRow) {
        matchedExistingAnimeIds.add(targetAnimeId);
        summary.recordsToUpdate.push({
          db: "hikari-catalog",
          table: "catalog_anime",
          id: a.id,
          existingId: targetAnimeId,
          bucket: "update",
          reason: match.reason,
          ...(match.matchedBy ? { matchedBy: match.matchedBy } : {}),
        });
      } else {
        summary.recordsNew.push({
          db: "hikari-catalog",
          table: "catalog_anime",
          id: a.id,
          bucket: "insert",
          reason: match.reason,
        });
      }

      // Nunca sobrescreve campos próprios preenchidos do Hikari com null/vazio do Kitsu!
      stmts.push({
        sql: `INSERT INTO "catalog_anime" (
          "id", "title", "anilistId", "malId", "kitsuId",
          "titleRomaji", "titleEnglish", "titleNative",
          "cover", "banner", "synopsis",
          "format", "status", "episodesCount", "year", "season",
          "genres", "trailerId", "title_norm", "search_blob",
          "hidden", "score", "popularity", "trending",
          "country_of_origin", "createdAt", "updatedAt"
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT("id") DO UPDATE SET
          "title" = COALESCE(NULLIF(trim("catalog_anime"."title"), ''), excluded."title"),
          "anilistId" = COALESCE("catalog_anime"."anilistId", excluded."anilistId"),
          "malId" = COALESCE("catalog_anime"."malId", excluded."malId"),
          "kitsuId" = COALESCE("catalog_anime"."kitsuId", excluded."kitsuId"),
          "titleRomaji" = COALESCE(NULLIF(trim("catalog_anime"."titleRomaji"), ''), excluded."titleRomaji"),
          "titleEnglish" = COALESCE(NULLIF(trim("catalog_anime"."titleEnglish"), ''), excluded."titleEnglish"),
          "titleNative" = COALESCE(NULLIF(trim("catalog_anime"."titleNative"), ''), excluded."titleNative"),
          "cover" = COALESCE(NULLIF(trim("catalog_anime"."cover"), ''), excluded."cover"),
          "banner" = COALESCE(NULLIF(trim("catalog_anime"."banner"), ''), excluded."banner"),
          "synopsis" = COALESCE(NULLIF(trim("catalog_anime"."synopsis"), ''), excluded."synopsis"),
          "format" = COALESCE(NULLIF(trim("catalog_anime"."format"), ''), excluded."format"),
          "status" = COALESCE(NULLIF(trim("catalog_anime"."status"), ''), excluded."status"),
          "episodesCount" = COALESCE("catalog_anime"."episodesCount", excluded."episodesCount"),
          "year" = COALESCE("catalog_anime"."year", excluded."year"),
          "season" = COALESCE(NULLIF(trim("catalog_anime"."season"), ''), excluded."season"),
          "genres" = CASE
            WHEN "catalog_anime"."genres" IS NOT NULL AND trim("catalog_anime"."genres") NOT IN ('', '[]') THEN "catalog_anime"."genres"
            ELSE excluded."genres"
          END,
          "trailerId" = COALESCE(NULLIF(trim("catalog_anime"."trailerId"), ''), excluded."trailerId"),
          "title_norm" = COALESCE(NULLIF(trim("catalog_anime"."title_norm"), ''), excluded."title_norm"),
          "search_blob" = COALESCE(NULLIF(trim("catalog_anime"."search_blob"), ''), excluded."search_blob"),
          "hidden" = "catalog_anime"."hidden",
          "score" = COALESCE("catalog_anime"."score", excluded."score"),
          "popularity" = COALESCE("catalog_anime"."popularity", excluded."popularity"),
          "updatedAt" = excluded."updatedAt"`,
        args: [
          targetAnimeId,
          a.title,
          a.anilistId,
          a.malId,
          a.kitsuId,
          a.titleRomaji,
          a.titleEnglish,
          a.titleNative,
          a.cover,
          a.banner,
          a.synopsis,
          a.format,
          a.status,
          a.episodesCount,
          a.year,
          a.season,
          JSON.stringify(a.genres),
          a.trailerId,
          a.title_norm,
          a.search_blob,
          a.hidden,
          a.score,
          a.popularity,
          a.trending,
          a.country_of_origin,
          nowIso,
          nowIso,
        ],
      });

      for (const alias of bundle.aliases) {
        const key = `${targetAnimeId}::${alias.alias_norm}`;
        incomingAliasKeys.add(key);
        stmts.push({
          sql: `INSERT INTO "anime_alias" ("anime_id", "alias", "alias_norm")
            VALUES (?, ?, ?)
            ON CONFLICT("anime_id", "alias_norm") DO UPDATE SET
              "alias" = COALESCE(NULLIF(trim("anime_alias"."alias"), ''), excluded."alias")`,
          args: [targetAnimeId, alias.alias, alias.alias_norm],
        });
      }

      for (const idAlias of bundle.idAliases) {
        incomingIdAliasKeys.add(idAlias.old_id);
        stmts.push({
          sql: `INSERT INTO "catalog_anime_id_alias" (
            "old_id", "current_id", "anilist_id", "mal_id", "kitsu_id",
            "title_norm", "format", "year", "is_dubbed", "created_at", "updated_at"
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT("old_id") DO UPDATE SET
            "current_id" = COALESCE(NULLIF(trim("catalog_anime_id_alias"."current_id"), ''), excluded."current_id"),
            "anilist_id" = COALESCE("catalog_anime_id_alias"."anilist_id", excluded."anilist_id"),
            "mal_id" = COALESCE("catalog_anime_id_alias"."mal_id", excluded."mal_id"),
            "kitsu_id" = COALESCE("catalog_anime_id_alias"."kitsu_id", excluded."kitsu_id"),
            "title_norm" = COALESCE(NULLIF(trim("catalog_anime_id_alias"."title_norm"), ''), excluded."title_norm"),
            "format" = COALESCE(NULLIF(trim("catalog_anime_id_alias"."format"), ''), excluded."format"),
            "year" = COALESCE("catalog_anime_id_alias"."year", excluded."year"),
            "updated_at" = excluded."updated_at"`,
          args: [
            idAlias.old_id,
            targetAnimeId,
            idAlias.anilist_id,
            idAlias.mal_id,
            idAlias.kitsu_id,
            idAlias.title_norm,
            idAlias.format,
            idAlias.year,
            idAlias.is_dubbed,
            nowIso,
            nowIso,
          ],
        });
      }
    }

    // Preserva todos os animes exclusivos do Hikari (nunca apaga por ausência no Kitsu!)
    for (const row of existingAnimeRows) {
      const id = String(row.id ?? "");
      if (!matchedExistingAnimeIds.has(id)) {
        summary.recordsPreservedHikariExclusive.push({
          db: "hikari-catalog",
          table: "catalog_anime",
          id,
          bucket: "preserved_hikari_exclusive",
          reason: hasIncomingBundles
            ? "sem_correspondencia_inequivoca_no_kitsu_preservado"
            : "sem_bundles_kitsu_fornecidos_todos_preservados",
        });
      }
    }

    // Preserva todos os aliases exclusivos do Hikari
    const aliasRes = await client.execute(
      `SELECT "anime_id", "alias", "alias_norm" FROM "anime_alias"`,
    );
    for (const raw of aliasRes.rows) {
      const r = raw as Record<string, unknown>;
      const animeId = String(r.anime_id ?? "");
      const aliasNorm = String(r.alias_norm ?? "");
      const key = `${animeId}::${aliasNorm}`;
      if (!incomingAliasKeys.has(key)) {
        summary.recordsPreservedHikariExclusive.push({
          db: "hikari-catalog",
          table: "anime_alias",
          id: key,
          bucket: "preserved_hikari_exclusive",
          reason: "alias_exclusivo_hikari_preservado",
        });
      }
    }

    const idAliasRes = await client.execute(
      `SELECT "old_id", "current_id" FROM "catalog_anime_id_alias"`,
    );
    for (const raw of idAliasRes.rows) {
      const r = raw as Record<string, unknown>;
      const oldId = String(r.old_id ?? "");
      if (!incomingIdAliasKeys.has(oldId)) {
        summary.recordsPreservedHikariExclusive.push({
          db: "hikari-catalog",
          table: "catalog_anime_id_alias",
          id: oldId,
          bucket: "preserved_hikari_exclusive",
          reason: "id_alias_exclusivo_hikari_preservado",
        });
      }
    }

    // Nunca descarta tabelas legadas de entidade em hikari-catalog automaticamente
    for (const legacyTable of LEGACY_CATALOG_ENTITY_TABLES_ORDER) {
      if (!existingTables.has(legacyTable)) continue;
      const cnt = await countTableRows(client, legacyTable);
      if (cnt > 0) {
        summary.unreconstructableRelations.push({
          db: "hikari-catalog",
          table: legacyTable,
          id: `${legacyTable} (${cnt})`,
          bucket: "unreconstructable_relation",
          reason: "linhas_legadas_em_hikari_catalog_preservadas_ate_auditoria",
        });
      }
    }

    statementsByDb.set("hikari-catalog", stmts);
  }

  // === hikari-entities ===
  if (targetDbs.includes("hikari-entities") && clientByDb["hikari-entities"]) {
    const client = clientByDb["hikari-entities"]!;
    const stmts: InStatement[] = [];

    const existingCharIds = new Set(
      (await client.execute(`SELECT "id" FROM "catalog_character"`)).rows.map((r) =>
        String((r as Record<string, unknown>).id ?? ""),
      ),
    );
    const existingPersonIds = new Set(
      (await client.execute(`SELECT "id" FROM "catalog_person"`)).rows.map((r) =>
        String((r as Record<string, unknown>).id ?? ""),
      ),
    );
    const existingStudiosRes = await client.execute(`SELECT "id", "name" FROM "catalog_studio"`);
    const existingStudioByName = new Map<string, string>();
    for (const raw of existingStudiosRes.rows) {
      const r = raw as Record<string, unknown>;
      existingStudioByName.set(String(r.name ?? "").toLowerCase(), String(r.id ?? ""));
    }
    const existingCompaniesRes = await client.execute(`SELECT "id", "name" FROM "catalog_company"`);
    const existingCompanyByName = new Map<string, string>();
    for (const raw of existingCompaniesRes.rows) {
      const r = raw as Record<string, unknown>;
      existingCompanyByName.set(String(r.name ?? "").toLowerCase(), String(r.id ?? ""));
    }

    const incomingCharIds = new Set<string>();
    const incomingPersonIds = new Set<string>();
    const incomingStudioNames = new Set<string>();
    const incomingCompanyNames = new Set<string>();
    const incomingAnimeCharKeys = new Set<string>();
    const incomingVaKeys = new Set<string>();
    const incomingAnimeStudioKeys = new Set<string>();
    const incomingAnimeCompanyKeys = new Set<string>();
    const incomingAnimeStaffKeys = new Set<string>();

    for (const bundle of bundles) {
      const targetAnimeId = matchedAnimeIdMap.get(bundle.anime.id) ?? bundle.anime.id;
      const charIdsInBundle = new Set(bundle.characters.map((c) => c.id));
      const personIdsInBundle = new Set(bundle.people.map((p) => p.id));
      const studioById = new Map(bundle.studios.map((s) => [s.id, s]));
      const companyById = new Map(bundle.companies.map((c) => [c.id, c]));

      for (const ch of bundle.characters) {
        incomingCharIds.add(ch.id);
        summary[existingCharIds.has(ch.id) ? "recordsToUpdate" : "recordsNew"].push({
          db: "hikari-entities",
          table: "catalog_character",
          id: ch.id,
          bucket: existingCharIds.has(ch.id) ? "update" : "insert",
          reason: existingCharIds.has(ch.id) ? "atualizacao_preservando_campos_hikari" : "novo_personagem_kitsu",
        });
        stmts.push({
          sql: `INSERT INTO "catalog_character" ("id", "name", "nativeName", "imageUrl", "description", "createdAt", "updatedAt")
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT("id") DO UPDATE SET
              "name" = COALESCE(NULLIF(trim("catalog_character"."name"), ''), excluded."name"),
              "nativeName" = COALESCE(NULLIF(trim("catalog_character"."nativeName"), ''), excluded."nativeName"),
              "imageUrl" = COALESCE(NULLIF(trim("catalog_character"."imageUrl"), ''), excluded."imageUrl"),
              "description" = COALESCE(NULLIF(trim("catalog_character"."description"), ''), excluded."description"),
              "updatedAt" = excluded."updatedAt"`,
          args: [ch.id, ch.name, ch.nativeName, ch.imageUrl, ch.description, nowIso, nowIso],
        });
      }

      for (const p of bundle.people) {
        incomingPersonIds.add(p.id);
        summary[existingPersonIds.has(p.id) ? "recordsToUpdate" : "recordsNew"].push({
          db: "hikari-entities",
          table: "catalog_person",
          id: p.id,
          bucket: existingPersonIds.has(p.id) ? "update" : "insert",
          reason: existingPersonIds.has(p.id) ? "atualizacao_preservando_campos_hikari" : "nova_pessoa_kitsu",
        });
        stmts.push({
          sql: `INSERT INTO "catalog_person" ("id", "name", "nativeName", "imageUrl", "biography", "createdAt", "updatedAt")
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT("id") DO UPDATE SET
              "name" = COALESCE(NULLIF(trim("catalog_person"."name"), ''), excluded."name"),
              "nativeName" = COALESCE(NULLIF(trim("catalog_person"."nativeName"), ''), excluded."nativeName"),
              "imageUrl" = COALESCE(NULLIF(trim("catalog_person"."imageUrl"), ''), excluded."imageUrl"),
              "biography" = COALESCE(NULLIF(trim("catalog_person"."biography"), ''), excluded."biography"),
              "updatedAt" = excluded."updatedAt"`,
          args: [p.id, p.name, p.nativeName, p.imageUrl, p.biography, nowIso, nowIso],
        });
      }

      for (const st of bundle.studios) {
        const lower = st.name.toLowerCase();
        incomingStudioNames.add(lower);
        const existingId = existingStudioByName.get(lower);
        summary[existingId ? "recordsToUpdate" : "recordsNew"].push({
          db: "hikari-entities",
          table: "catalog_studio",
          id: st.id,
          ...(existingId ? { existingId } : {}),
          bucket: existingId ? "update" : "insert",
          reason: existingId ? "estudio_existente_preservando_id_e_campos" : "novo_estudio_kitsu",
        });
        stmts.push({
          sql: `INSERT INTO "catalog_studio" ("id", "name", "logoUrl", "establishedYear", "description", "createdAt", "updatedAt")
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT("name") DO UPDATE SET
              "logoUrl" = COALESCE(NULLIF(trim("catalog_studio"."logoUrl"), ''), excluded."logoUrl"),
              "establishedYear" = COALESCE("catalog_studio"."establishedYear", excluded."establishedYear"),
              "description" = COALESCE(NULLIF(trim("catalog_studio"."description"), ''), excluded."description"),
              "updatedAt" = excluded."updatedAt"`,
          args: [st.id, st.name, st.logoUrl, st.establishedYear, st.description, nowIso, nowIso],
        });
      }

      for (const comp of bundle.companies) {
        const lower = comp.name.toLowerCase();
        incomingCompanyNames.add(lower);
        const existingId = existingCompanyByName.get(lower);
        summary[existingId ? "recordsToUpdate" : "recordsNew"].push({
          db: "hikari-entities",
          table: "catalog_company",
          id: comp.id,
          ...(existingId ? { existingId } : {}),
          bucket: existingId ? "update" : "insert",
          reason: existingId ? "empresa_existente_preservando_id_e_campos" : "nova_empresa_kitsu",
        });
        stmts.push({
          sql: `INSERT INTO "catalog_company" ("id", "name", "logoUrl", "website", "createdAt", "updatedAt")
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT("name") DO UPDATE SET
              "logoUrl" = COALESCE(NULLIF(trim("catalog_company"."logoUrl"), ''), excluded."logoUrl"),
              "website" = COALESCE(NULLIF(trim("catalog_company"."website"), ''), excluded."website"),
              "updatedAt" = excluded."updatedAt"`,
          args: [comp.id, comp.name, comp.logoUrl, comp.website, nowIso, nowIso],
        });
      }

      for (const rel of bundle.animeCharacters) {
        if (!charIdsInBundle.has(rel.characterId)) continue;
        incomingAnimeCharKeys.add(`${targetAnimeId}::${rel.characterId}`);
        stmts.push({
          sql: `INSERT INTO "anime_character" ("animeId", "characterId", "role", "createdAt")
            VALUES (?, ?, ?, ?)
            ON CONFLICT("animeId", "characterId") DO UPDATE SET
              "role" = COALESCE(NULLIF(trim("anime_character"."role"), ''), excluded."role")`,
          args: [targetAnimeId, rel.characterId, rel.role, nowIso],
        });
      }

      for (const va of bundle.voiceActors) {
        if (!charIdsInBundle.has(va.characterId) || !personIdsInBundle.has(va.personId)) continue;
        incomingVaKeys.add(`${targetAnimeId}::${va.characterId}::${va.personId}::${va.language}`);
        stmts.push({
          sql: `INSERT INTO "character_voice_actor" ("animeId", "characterId", "personId", "language", "createdAt")
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT("animeId", "characterId", "personId", "language") DO NOTHING`,
          args: [targetAnimeId, va.characterId, va.personId, va.language, nowIso],
        });
      }

      for (const rel of bundle.animeStudios) {
        const studio = studioById.get(rel.studioId);
        if (!studio) continue;
        incomingAnimeStudioKeys.add(`${targetAnimeId}::${studio.name.toLowerCase()}`);
        stmts.push({
          sql: `INSERT INTO "anime_studio" ("animeId", "studioId", "isMain", "createdAt")
            SELECT ?, s."id", ?, ?
            FROM "catalog_studio" s WHERE s."name" = ?
            ON CONFLICT("animeId", "studioId") DO UPDATE SET
              "isMain" = MAX("anime_studio"."isMain", excluded."isMain")`,
          args: [targetAnimeId, rel.isMain, nowIso, studio.name],
        });
      }

      for (const rel of bundle.animeCompanies) {
        const comp = companyById.get(rel.companyId);
        if (!comp) continue;
        incomingAnimeCompanyKeys.add(`${targetAnimeId}::${comp.name.toLowerCase()}::${rel.role}`);
        stmts.push({
          sql: `INSERT INTO "anime_company" ("animeId", "companyId", "role", "createdAt")
            SELECT ?, c."id", ?, ?
            FROM "catalog_company" c WHERE c."name" = ?
            ON CONFLICT("animeId", "companyId", "role") DO NOTHING`,
          args: [targetAnimeId, rel.role, nowIso, comp.name],
        });
      }

      for (const st of bundle.staff) {
        if (!personIdsInBundle.has(st.personId)) continue;
        incomingAnimeStaffKeys.add(`${targetAnimeId}::${st.personId}::${st.role}`);
        stmts.push({
          sql: `INSERT INTO "anime_staff" ("animeId", "personId", "role", "createdAt")
            VALUES (?, ?, ?, ?)
            ON CONFLICT("animeId", "personId", "role") DO NOTHING`,
          args: [targetAnimeId, st.personId, st.role, nowIso],
        });
      }
    }

    // Preserva personagens, pessoas, estúdios, empresas e relações exclusivos do Hikari
    for (const id of existingCharIds) {
      if (!incomingCharIds.has(id)) {
        summary.recordsPreservedHikariExclusive.push({
          db: "hikari-entities",
          table: "catalog_character",
          id,
          bucket: "preserved_hikari_exclusive",
          reason: "personagem_exclusivo_hikari_preservado",
        });
      }
    }
    for (const id of existingPersonIds) {
      if (!incomingPersonIds.has(id)) {
        summary.recordsPreservedHikariExclusive.push({
          db: "hikari-entities",
          table: "catalog_person",
          id,
          bucket: "preserved_hikari_exclusive",
          reason: "pessoa_exclusiva_hikari_preservada",
        });
      }
    }
    for (const [lower, id] of existingStudioByName.entries()) {
      if (!incomingStudioNames.has(lower)) {
        summary.recordsPreservedHikariExclusive.push({
          db: "hikari-entities",
          table: "catalog_studio",
          id,
          bucket: "preserved_hikari_exclusive",
          reason: "estudio_exclusivo_hikari_preservado",
        });
      }
    }
    for (const [lower, id] of existingCompanyByName.entries()) {
      if (!incomingCompanyNames.has(lower)) {
        summary.recordsPreservedHikariExclusive.push({
          db: "hikari-entities",
          table: "catalog_company",
          id,
          bucket: "preserved_hikari_exclusive",
          reason: "empresa_exclusiva_hikari_preservada",
        });
      }
    }

    for (const raw of (await client.execute(`SELECT "animeId", "characterId" FROM "anime_character"`)).rows) {
      const r = raw as Record<string, unknown>;
      const key = `${String(r.animeId ?? "")}::${String(r.characterId ?? "")}`;
      if (!incomingAnimeCharKeys.has(key)) {
        summary.recordsPreservedHikariExclusive.push({
          db: "hikari-entities",
          table: "anime_character",
          id: key,
          bucket: "preserved_hikari_exclusive",
          reason: "relacao_personagem_exclusiva_hikari_preservada",
        });
      }
    }
    for (const raw of (await client.execute(`SELECT "animeId", "characterId", "personId", "language" FROM "character_voice_actor"`)).rows) {
      const r = raw as Record<string, unknown>;
      const key = `${String(r.animeId ?? "")}::${String(r.characterId ?? "")}::${String(r.personId ?? "")}::${String(r.language ?? "")}`;
      if (!incomingVaKeys.has(key)) {
        summary.recordsPreservedHikariExclusive.push({
          db: "hikari-entities",
          table: "character_voice_actor",
          id: key,
          bucket: "preserved_hikari_exclusive",
          reason: "vinculo_dublador_exclusivo_hikari_preservado",
        });
      }
    }
    for (const raw of (await client.execute(`SELECT s."name" AS studioName, rel."animeId" FROM "anime_studio" rel LEFT JOIN "catalog_studio" s ON s."id" = rel."studioId"`)).rows) {
      const r = raw as Record<string, unknown>;
      const key = `${String(r.animeId ?? "")}::${String(r.studioName ?? "").toLowerCase()}`;
      if (!incomingAnimeStudioKeys.has(key)) {
        summary.recordsPreservedHikariExclusive.push({
          db: "hikari-entities",
          table: "anime_studio",
          id: key,
          bucket: "preserved_hikari_exclusive",
          reason: "relacao_estudio_exclusiva_hikari_preservada",
        });
      }
    }
    for (const raw of (await client.execute(`SELECT c."name" AS companyName, rel."animeId", rel."role" FROM "anime_company" rel LEFT JOIN "catalog_company" c ON c."id" = rel."companyId"`)).rows) {
      const r = raw as Record<string, unknown>;
      const key = `${String(r.animeId ?? "")}::${String(r.companyName ?? "").toLowerCase()}::${String(r.role ?? "")}`;
      if (!incomingAnimeCompanyKeys.has(key)) {
        summary.recordsPreservedHikariExclusive.push({
          db: "hikari-entities",
          table: "anime_company",
          id: key,
          bucket: "preserved_hikari_exclusive",
          reason: "relacao_empresa_exclusiva_hikari_preservada",
        });
      }
    }
    for (const raw of (await client.execute(`SELECT "animeId", "personId", "role" FROM "anime_staff"`)).rows) {
      const r = raw as Record<string, unknown>;
      const key = `${String(r.animeId ?? "")}::${String(r.personId ?? "")}::${String(r.role ?? "")}`;
      if (!incomingAnimeStaffKeys.has(key)) {
        summary.recordsPreservedHikariExclusive.push({
          db: "hikari-entities",
          table: "anime_staff",
          id: key,
          bucket: "preserved_hikari_exclusive",
          reason: "relacao_staff_exclusiva_hikari_preservada",
        });
      }
    }

    statementsByDb.set("hikari-entities", stmts);
  }

  // === hikari-episodes ===
  if (targetDbs.includes("hikari-episodes") && clientByDb["hikari-episodes"]) {
    const client = clientByDb["hikari-episodes"]!;
    const stmts: InStatement[] = [];

    const existingSeasonKeys = new Set(
      (await client.execute(`SELECT "animeId", "number" FROM "catalog_season"`)).rows.map(
        (raw) => {
          const r = raw as Record<string, unknown>;
          return `${String(r.animeId ?? "")}::${Number(r.number ?? 0)}`;
        },
      ),
    );
    const existingEpsRes = await client.execute(
      `SELECT "id", "animeId", "seasonNumber", "number" FROM "catalog_episode"`,
    );
    const existingEpById = new Map<string, Record<string, unknown>>();
    const existingEpByAsn = new Map<string, Record<string, unknown>[]>();
    for (const raw of existingEpsRes.rows) {
      const r = raw as Record<string, unknown>;
      const id = String(r.id ?? "");
      if (id) existingEpById.set(id, r);
      const asn = `${String(r.animeId ?? "")}::${Number(r.seasonNumber ?? 1)}::${Number(r.number ?? 0)}`;
      existingEpByAsn.set(asn, [...(existingEpByAsn.get(asn) ?? []), r]);
    }

    const matchedExistingSeasonKeys = new Set<string>();
    const matchedExistingEpIds = new Set<string>();

    for (const bundle of bundles) {
      const targetAnimeId = matchedAnimeIdMap.get(bundle.anime.id) ?? bundle.anime.id;
      for (const season of bundle.seasons) {
        const key = `${targetAnimeId}::${season.number}`;
        matchedExistingSeasonKeys.add(key);
        summary[existingSeasonKeys.has(key) ? "recordsToUpdate" : "recordsNew"].push({
          db: "hikari-episodes",
          table: "catalog_season",
          id: key,
          bucket: existingSeasonKeys.has(key) ? "update" : "insert",
          reason: existingSeasonKeys.has(key)
            ? "temporada_existente_preservando_titulo_hikari"
            : "nova_temporada_kitsu",
        });
        stmts.push({
          sql: `INSERT INTO "catalog_season" ("animeId", "number", "title", "position", "createdAt")
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT("animeId", "number") DO UPDATE SET
              "title" = COALESCE(NULLIF(trim("catalog_season"."title"), ''), excluded."title"),
              "position" = COALESCE("catalog_season"."position", excluded."position")`,
          args: [targetAnimeId, season.number, season.title, season.position, nowIso],
        });
      }

      for (const ep of bundle.episodes) {
        const asn = `${targetAnimeId}::${ep.seasonNumber}::${ep.number}`;
        const asnMatches = existingEpByAsn.get(asn) ?? [];
        const idMatch = existingEpById.get(ep.id);

        if (asnMatches.length > 1) {
          summary.recordsAmbiguous.push({
            db: "hikari-episodes",
            table: "catalog_episode",
            id: ep.id,
            bucket: "ambiguous",
            candidateIds: asnMatches.map((m) => String(m.id)),
            reason: "multiplos_episodios_para_mesmo_anime_temporada_numero",
          });
          continue;
        }
        if (idMatch) {
          const existingAsn = `${String(idMatch.animeId ?? "")}::${Number(idMatch.seasonNumber ?? 1)}::${Number(idMatch.number ?? 0)}`;
          if (existingAsn !== asn) {
            summary.identifierConflicts.push({
              db: "hikari-episodes",
              table: "catalog_episode",
              id: ep.id,
              bucket: "identifier_conflict",
              candidateIds: [String(idMatch.id)],
              reason: `episodio_id_conflitante (${existingAsn} vs ${asn})`,
            });
            continue;
          }
        }

        const existing = asnMatches[0] ?? idMatch;
        const targetEpId = existing ? String(existing.id) : ep.id;
        if (existing) {
          matchedExistingEpIds.add(targetEpId);
          summary.recordsToUpdate.push({
            db: "hikari-episodes",
            table: "catalog_episode",
            id: ep.id,
            existingId: targetEpId,
            bucket: "update",
            matchedBy: asnMatches[0] ? "anime_season_number" : "id",
            reason: "episodio_atualizado_preservando_video_audio_opening_badges_player_id",
          });
        } else {
          summary.recordsNew.push({
            db: "hikari-episodes",
            table: "catalog_episode",
            id: ep.id,
            bucket: "insert",
            reason: "novo_episodio_kitsu_sem_url_inventada",
          });
        }

        stmts.push({
          sql: `INSERT INTO "catalog_episode" (
            "id", "animeId", "seasonNumber", "number",
            "title", "duration", "synopsis",
            "published", "publishedAt", "createdAt", "updatedAt"
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT("animeId", "seasonNumber", "number") DO UPDATE SET
            "title" = COALESCE(NULLIF(trim("catalog_episode"."title"), ''), excluded."title"),
            "duration" = COALESCE(NULLIF(trim("catalog_episode"."duration"), ''), excluded."duration"),
            "synopsis" = COALESCE(NULLIF(trim("catalog_episode"."synopsis"), ''), excluded."synopsis"),
            "publishedAt" = COALESCE("catalog_episode"."publishedAt", excluded."publishedAt"),
            "updatedAt" = excluded."updatedAt"`,
          args: [
            targetEpId,
            targetAnimeId,
            ep.seasonNumber,
            ep.number,
            ep.title,
            ep.duration,
            ep.synopsis,
            ep.published,
            ep.publishedAt,
            nowIso,
            nowIso,
          ],
        });
      }
    }

    for (const key of existingSeasonKeys) {
      if (!matchedExistingSeasonKeys.has(key)) {
        summary.recordsPreservedHikariExclusive.push({
          db: "hikari-episodes",
          table: "catalog_season",
          id: key,
          bucket: "preserved_hikari_exclusive",
          reason: "temporada_exclusiva_hikari_preservada",
        });
      }
    }
    for (const [id] of existingEpById.entries()) {
      if (!matchedExistingEpIds.has(id)) {
        summary.recordsPreservedHikariExclusive.push({
          db: "hikari-episodes",
          table: "catalog_episode",
          id,
          bucket: "preserved_hikari_exclusive",
          reason: "episodio_exclusivo_hikari_preservado",
        });
      }
    }
    // TODAS as fontes de reprodução são sempre preservadas e não reconstruíveis pelo Kitsu!
    const srcRows = (await client.execute(`SELECT "id" FROM "episode_sources"`)).rows;
    for (const raw of srcRows) {
      const id = String((raw as Record<string, unknown>).id ?? "");
      summary.recordsPreservedHikariExclusive.push({
        db: "hikari-episodes",
        table: "episode_sources",
        id,
        bucket: "preserved_hikari_exclusive",
        reason: "fonte_de_reproducao_hikari_preservada",
      });
      summary.unreconstructableRelations.push({
        db: "hikari-episodes",
        table: "episode_sources",
        id,
        bucket: "unreconstructable_relation",
        reason: "fontes_de_reproducao_nao_existem_no_kitsu",
      });
    }

    statementsByDb.set("hikari-episodes", stmts);
  }

  // hikari-public-read nunca sofre exclusão destrutiva aqui
  if (targetDbs.includes("hikari-public-read")) {
    statementsByDb.set("hikari-public-read", []);
  }

  void nonEmpty;
  return {
    summary: finalizeReconciliationSummary(summary),
    statementsByDb,
  };
}

/**
 * Executa prévia (DRY-RUN padrão, estritamente somente leitura) ou reconciliação
 * segura e NÃO DESTRUTIVA nos quatro bancos Turso.
 *
 * Garantias:
 * - NÃO apaga registros exclusivos do Hikari, aliases, personagens, pessoas, dubladores,
 *   estúdios, empresas, relações, temporadas, episódios, fontes ou metadados próprios.
 * - NÃO sobrescreve campos próprios preenchidos com null/vazio do Kitsu.
 * - Bloqueia EXECUTE se qualquer cliente não oferecer transação real (`client.transaction`).
 * - Bloqueia EXECUTE se não houver manifesto de backup validado dos quatro bancos.
 * - Bloqueia EXECUTE se houver conflito de identificadores ou correspondência ambígua.
 * - Processa `hikari-public-read` sempre por último e nunca o promove após falha primária.
 * - Nunca afirma atomicidade distribuída entre os 4 bancos (`crossDatabaseAtomicity = false`).
 */
export async function replaceFourDbContent(
  clients: Partial<FourDbClients>,
  options: ReplaceContentOptions = {},
): Promise<ReplaceContentReport> {
  const dryRun = options.dryRun !== false;
  const confirm = options.confirm === true;
  const targetConfirm = options.targetConfirm ?? "";
  const preservePlaybackSources = options.preservePlaybackSources !== false;

  const targetDbs = parseAndValidateTargetDbs(options.only);
  const backupAndRecoveryPlan = buildFourDbBackupAndRecoveryPlan();
  const backupValidation = validateFourDbBackupManifest(
    options.backupManifest,
    targetDbs,
  );

  if (!dryRun) {
    if (!confirm || targetConfirm !== "FOUR_DBS") {
      throw new Error(
        'Limpeza real bloqueada: exige dryRun=false, confirm=true e targetConfirm="FOUR_DBS".',
      );
    }
    if (!backupValidation.valid || options.backupFilesVerified !== true) {
      throw new BackupRequiredError([
        ...backupValidation.errors,
        ...(options.backupFilesVerified === true ? [] : ["arquivos de backup/evidência não verificados pelo CLI"]),
      ]);
    }
  }

  const startedAt = new Date().toISOString();
  const rawClientByDb: Record<ManagedTursoDbName, Client | undefined> = {
    "hikari-catalog": clients.catalog,
    "hikari-entities": clients.entities,
    "hikari-episodes": clients.episodes,
    "hikari-public-read": clients.publicRead,
  };
  const clientByDb: Record<ManagedTursoDbName, Client | undefined> = dryRun
    ? {
        "hikari-catalog": rawClientByDb["hikari-catalog"]
          ? wrapReadOnlyForDryRun(rawClientByDb["hikari-catalog"])
          : undefined,
        "hikari-entities": rawClientByDb["hikari-entities"]
          ? wrapReadOnlyForDryRun(rawClientByDb["hikari-entities"])
          : undefined,
        "hikari-episodes": rawClientByDb["hikari-episodes"]
          ? wrapReadOnlyForDryRun(rawClientByDb["hikari-episodes"])
          : undefined,
        "hikari-public-read": rawClientByDb["hikari-public-read"]
          ? wrapReadOnlyForDryRun(rawClientByDb["hikari-public-read"])
          : undefined,
      }
    : rawClientByDb;

  // === FASE 1: Validação completa de presença, schema e capacidade transacional ANTES de iniciar ===
  const existingTablesByDb = new Map<ManagedTursoDbName, Set<string>>();
  const missingTxDbs: ManagedTursoDbName[] = [];

  for (const dbName of targetDbs) {
    const client = clientByDb[dbName];
    if (!client) {
      throw new Error(
        `Reconciliação abortada antes de iniciar: cliente ausente para o banco obrigatório "${dbName}".`,
      );
    }
    if (!dryRun && typeof rawClientByDb[dbName]?.transaction !== "function") {
      missingTxDbs.push(dbName);
    }
    const existing = await listExistingTables(client);
    const missing = REQUIRED_SCHEMA_TABLES[dbName].filter((t) => !existing.has(t));
    if (missing.length > 0) {
      throw new Error(
        `Reconciliação abortada antes de iniciar: schema incompatível em "${dbName}" (tabelas ausentes: ${missing.join(", ")}).`,
      );
    }
    existingTablesByDb.set(dbName, existing);
  }

  if (!dryRun && missingTxDbs.length > 0) {
    throw new TransactionRequiredError(missingTxDbs);
  }

  // === FASE 2: Snapshot de preservação de fontes e metadados de reprodução ===
  let playbackSnapshot: PlaybackSnapshot | null = null;
  if (targetDbs.includes("hikari-episodes") && clientByDb["hikari-episodes"]) {
    playbackSnapshot = await snapshotPlaybackData(
      clientByDb["hikari-episodes"],
      clientByDb["hikari-catalog"] ?? null,
    );
  }

  // === FASE 3: Plano completo de reconciliação segura (somente leitura) ===
  const plan = await buildSafeReconciliationPlan(
    targetDbs,
    clientByDb,
    existingTablesByDb,
    options.incomingBundles,
  );

  if (
    !dryRun &&
    (plan.summary.identifierConflicts.length > 0 ||
      plan.summary.recordsAmbiguous.length > 0)
  ) {
    throw new ReconciliationConflictError(
      plan.summary.identifierConflicts,
      plan.summary.recordsAmbiguous,
    );
  }

  // === FASE 4: Execução (DRY-RUN somente leitura ou transações individuais por banco) ===
  const dbReports: PerDbCleanupReport[] = [];
  const allTables: TableClearCount[] = [];
  let haltedOnError = false;
  let globalError: string | undefined;

  for (const dbName of targetDbs) {
    const client = clientByDb[dbName]!;
    const existing = existingTablesByDb.get(dbName)!;
    const orderedTables = RECONCILIATION_TABLES_BY_DB[dbName];

    if (dryRun) {
      const tables: TableClearCount[] = [];
      let dbBefore = 0;
      for (const table of orderedTables) {
        if (!existing.has(table)) {
          const entry: TableClearCount = {
            db: dbName,
            table,
            present: false,
            rowsBefore: 0,
            rowsDeleted: 0,
            rowsPreserved: 0,
            rowsAfter: 0,
            preserved: false,
            reason: "tabela_ausente",
          };
          tables.push(entry);
          allTables.push(entry);
          continue;
        }
        const rowsBefore = await countTableRows(client, table);
        dbBefore += rowsBefore;
        const entry: TableClearCount = {
          db: dbName,
          table,
          present: true,
          rowsBefore,
          rowsDeleted: 0,
          rowsPreserved: rowsBefore,
          rowsAfter: rowsBefore,
          preserved: true,
          reason: "dry_run_reconciliacao_segura_nenhum_registro_sera_apagado",
        };
        tables.push(entry);
        allTables.push(entry);
      }
      dbReports.push({
        db: dbName,
        status: "dry_run",
        transactional: typeof rawClientByDb[dbName]?.transaction === "function",
        missingRequiredTables: [],
        totalRowsBefore: dbBefore,
        totalRowsDeleted: 0,
        totalRowsPreserved: dbBefore,
        totalRowsAfter: dbBefore,
        tables,
      });
      continue;
    }

    if (haltedOnError) {
      const untouchedTables: TableClearCount[] = [];
      let untouchedBefore = 0;
      for (const table of orderedTables) {
        if (!existing.has(table)) continue;
        const before = await countTableRows(client, table);
        untouchedBefore += before;
        const entry: TableClearCount = {
          db: dbName,
          table,
          present: true,
          rowsBefore: before,
          rowsDeleted: 0,
          rowsPreserved: before,
          rowsAfter: before,
          preserved: true,
          reason:
            dbName === "hikari-public-read"
              ? "public_read_bloqueado_apos_falha_em_banco_primario"
              : "execucao_interrompida_apos_falha_anterior",
        };
        untouchedTables.push(entry);
        allTables.push(entry);
      }
      dbReports.push({
        db: dbName,
        status: "not_started",
        transactional: true,
        missingRequiredTables: [],
        totalRowsBefore: untouchedBefore,
        totalRowsDeleted: 0,
        totalRowsPreserved: untouchedBefore,
        totalRowsAfter: untouchedBefore,
        tables: untouchedTables,
      });
      continue;
    }

    // REAL EXECUTE: transação obrigatória por banco (ZERO fallback direto!)
    const beforeCounts = new Map<string, number>();
    let tx: Transaction | null = null;

    try {
      for (const table of orderedTables) {
        if (existing.has(table)) {
          beforeCounts.set(table, await countTableRows(client, table));
        }
      }

      tx = await client.transaction("write");

      for (const table of orderedTables) {
        if (!existing.has(table)) continue;
        await options.onBeforeReconcileTable?.(dbName, table);
        await options.onBeforeDeleteTable?.(dbName, table);
      }

      const dbStatements = plan.statementsByDb.get(dbName) ?? [];
      for (const stmt of dbStatements) {
        await tx.execute(stmt);
      }

      await options.onBeforeCommit?.(dbName);
      await tx.commit();

      const tableResults: TableClearCount[] = [];
      let dbBefore = 0;
      let dbAfter = 0;
      for (const table of orderedTables) {
        if (!existing.has(table)) continue;
        const rowsBefore = beforeCounts.get(table) ?? 0;
        const rowsAfter = await countTableRows(client, table);
        dbBefore += rowsBefore;
        dbAfter += rowsAfter;
        tableResults.push({
          db: dbName,
          table,
          present: true,
          rowsBefore,
          rowsDeleted: 0,
          rowsPreserved: Math.min(rowsBefore, rowsAfter),
          rowsAfter,
          preserved: true,
          reason:
            dbStatements.length > 0
              ? "reconciliacao_nao_destrutiva_aplicada"
              : "registros_preservados_sem_exclusao",
        });
      }

      allTables.push(...tableResults);
      dbReports.push({
        db: dbName,
        status: "committed",
        transactional: true,
        missingRequiredTables: [],
        totalRowsBefore: dbBefore,
        totalRowsDeleted: 0,
        totalRowsPreserved: Math.min(dbBefore, dbAfter),
        totalRowsAfter: dbAfter,
        tables: tableResults,
      });
    } catch (error) {
      const dbError = error instanceof Error ? error.message : String(error ?? "erro desconhecido");
      let rolledBack = false;
      if (tx) {
        try {
          await tx.rollback();
          rolledBack = true;
        } catch {
          rolledBack = false;
        }
      }

      haltedOnError = true;
      globalError = `Falha ao reconciliar "${dbName}" (${dbError}). Estado da transação: ${rolledBack ? "rolled_back" : "failed"}.`;

      const reconciledTables: TableClearCount[] = [];
      let dbBefore = 0;
      let dbAfter = 0;
      for (const table of orderedTables) {
        if (!existing.has(table)) continue;
        const before = beforeCounts.get(table) ?? 0;
        const after = await countTableRows(client, table).catch(() => before);
        dbBefore += before;
        dbAfter += after;
        reconciledTables.push({
          db: dbName,
          table,
          present: true,
          rowsBefore: before,
          rowsDeleted: Math.max(0, before - after),
          rowsPreserved: after,
          rowsAfter: after,
          preserved: after > 0,
          reason: rolledBack ? "rollback_executado" : "falha_sem_rollback_confirmado",
        });
      }

      allTables.push(...reconciledTables);
      dbReports.push({
        db: dbName,
        status: rolledBack ? "rolled_back" : "failed",
        transactional: true,
        missingRequiredTables: [],
        totalRowsBefore: dbBefore,
        totalRowsDeleted: Math.max(0, dbBefore - dbAfter),
        totalRowsPreserved: dbAfter,
        totalRowsAfter: dbAfter,
        error: dbError,
        tables: reconciledTables,
      });
    }
  }

  const totalRowsBefore = dbReports.reduce((acc, d) => acc + d.totalRowsBefore, 0);
  const totalRowsDeleted = dbReports.reduce((acc, d) => acc + d.totalRowsDeleted, 0);
  const totalRowsPreserved = dbReports.reduce((acc, d) => acc + d.totalRowsPreserved, 0);
  const totalRowsAfter = dbReports.reduce((acc, d) => acc + d.totalRowsAfter, 0);

  return {
    mode: dryRun ? "DRY_RUN" : "EXECUTE",
    strategy: "safe_reconciliation",
    startedAt,
    finishedAt: new Date().toISOString(),
    crossDatabaseAtomicity: false,
    crossDatabaseAtomicityNote:
      "Quatro transações individuais por banco não constituem transação distribuída ACID. Em caso de falha após commit de um banco anterior, restaurar usando o manifesto de backup verificado do lote.",
    haltedOnError,
    ...(globalError ? { error: globalError } : {}),
    preservedStructures: [
      "_turso_migrations",
      "schemas_e_tabelas",
      "indices",
      "triggers",
      "catalog_anime_fts",
      "registros_exclusivos_hikari_sem_correspondencia_inequivoca",
      "aliases_e_relacoes_exclusivas_hikari",
      ...(preservePlaybackSources
        ? [
            "episode_sources (100% preservado)",
            "catalog_episode com videoUrl..videoUrl5, audio, opening_start/end, badges, hikari_player_episode_id ou fontes vinculadas",
          ]
        : []),
    ],
    playbackSnapshot,
    reconciliation: plan.summary,
    backupAndRecoveryPlan,
    backupValidation,
    dbReports,
    tables: allTables,
    totalRowsBefore,
    totalRowsDeleted,
    totalRowsPreserved,
    totalRowsAfter,
  };
}

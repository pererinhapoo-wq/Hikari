import { createHash, randomUUID } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { createClient, type Client, type InStatement, type InValue } from "@libsql/client/node";
import {
  TURSO_CATALOG_PRIMARY_EXPECTED_INDEXES,
  TURSO_EPISODES_EXPECTED_INDEXES,
  TURSO_EXPECTED_FTS5_TABLE_SQL,
  TURSO_EXPECTED_SEARCH_TRIGGERS,
  TURSO_EXPECTED_TRIGGER_SQL_DEFINITIONS,
  TURSO_FTS5_COMBINED_TEXT_EXPR,
  TURSO_PUBLIC_READ_EXPECTED_INDEXES,
  normalizeSqliteObjectSql,
  type TursoSearchTriggerName,
} from "../turso-catalog-config";
import { TURSO_ENTITIES_MIGRATIONS } from "../turso-entities-schema.server";
import { assertTursoUrlMatchesDatabase, normalizeTursoTargetUrl } from "./turso-target-identity";
import type {
  CatalogAnimeAliasRecord,
  CatalogAnimeIdAliasRecord,
  CatalogAnimeRecord,
  EntityAnimeCharacterRelation,
  EntityAnimeCompanyRelation,
  EntityAnimeStaffRelation,
  EntityAnimeStudioRelation,
  EntityCharacterRecord,
  EntityCharacterVoiceActorRelation,
  EntityCompanyRecord,
  EntityPersonRecord,
  EntityStudioRecord,
  EpisodeRecord,
  EpisodeSeasonRecord,
} from "./types";
import {
  resolveArtifactDirectory,
  streamAndVerifyJsonl,
  type VerifiedZipResult,
} from "./offline-zip";

// Hard safety lock: real remote Turso execution stays strictly disabled
// until independent audit explicitly approves a future release.
export const REAL_EXECUTION_LOCKED_PENDING_AUDIT = true as const;
export const FOUR_DB_CONFIRMATION_TOKEN = "HIKARI_PRINCIPAL_FOUR_DBS" as const;

export type OfflineImportMode = "PREPARE" | "DRY_RUN" | "EXECUTE";
export type FourDbLogicalName =
  | "hikari-catalog-principal"
  | "hikari-entities"
  | "hikari-episodes"
  | "hikari-public-read";

export const EPISODE_ANIME_IDS_EXCLUDED_FROM_STAGING = [
  "kitsu-51302",
  "kitsu-51303",
  "kitsu-51304",
] as const;

export const FOUR_DB_TARGET_NAMES: readonly FourDbLogicalName[] = [
  "hikari-catalog-principal",
  "hikari-entities",
  "hikari-episodes",
  "hikari-public-read",
] as const;

export const EXPECTED_OFFLINE_VOLUMES = {
  catalog: {
    animes: 22_669,
    aliases: 71_446,
    idAliases: 22_669,
    total: 116_784,
  },
  entities: {
    characters: 73_873,
    people: 19_314,
    studios: 526,
    companies: 1_455,
    animeCharacters: 119_284,
    characterVoiceActors: 202_305,
    animeStaff: 110_074,
    animeStudios: 2_693,
    animeCompanies: 28_291,
    total: 557_815,
  },
  episodes: {
    seasons: 22_767,
    episodes: 293_052,
    rawAuditKitsuEpisodes: 293_100,
    totalNormalized: 315_819,
  },
  publicRead: {
    publicAnimeProjection: 22_669,
    publicAnimeAliasProjection: 22_669,
    publicEpisodeProjection: 293_052,
    total: 338_425,
  },
} as const;

export const ENTITY_FILE_NAMES = [
  "characters",
  "people",
  "studios",
  "companies",
  "anime-characters",
  "character-voice-actors",
  "anime-staff",
  "anime-studios",
  "anime-companies",
] as const;
export type EntityFileName = (typeof ENTITY_FILE_NAMES)[number];

export const EPISODE_FILE_NAMES = ["seasons", "episodes", "kitsu-episodes"] as const;
export type EpisodeFileName = (typeof EPISODE_FILE_NAMES)[number];

export const EXPECTED_ENTITIES_INDEXES = [
  "anime_character_characterId_idx",
  "character_voice_actor_personId_idx",
  "character_voice_actor_lookup_idx",
  "anime_studio_studioId_idx",
  "anime_company_companyId_idx",
  "anime_staff_personId_idx",
] as const;

export const INDEX_COUNT_BY_TABLE: Record<string, number> = {
  catalog_anime: 14,
  catalog_anime_id_alias: 5,
  anime_alias: 1,
  catalog_character: 0,
  catalog_studio: 1, // UNIQUE(name)
  catalog_company: 1, // UNIQUE(name)
  catalog_person: 0,
  anime_character: 1,
  character_voice_actor: 2,
  anime_studio: 1,
  anime_company: 1,
  anime_staff: 1,
  catalog_season: 1,
  catalog_episode: 5,
  episode_sources: 4,
  public_anime_projection: 4,
  public_episode_projection: 3,
  public_anime_alias_projection: 4,
};

export const FK_SAFE_INSERT_ORDER: Record<FourDbLogicalName, readonly string[]> = {
  "hikari-catalog-principal": [
    "catalog_anime",
    "anime_alias",
    "catalog_anime_id_alias",
  ],
  "hikari-entities": [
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
    "catalog_season",
    "catalog_episode",
  ],
  "hikari-public-read": [
    "public_anime_projection",
    "public_anime_alias_projection",
    "public_episode_projection",
  ],
};

export const FK_SAFE_DELETE_ORDER: Record<FourDbLogicalName, readonly string[]> = {
  "hikari-catalog-principal": [
    "catalog_anime_id_alias",
    "anime_alias",
    "catalog_anime",
  ],
  "hikari-entities": [
    "character_voice_actor",
    "anime_character",
    "anime_studio",
    "anime_company",
    "anime_staff",
    "catalog_character",
    "catalog_studio",
    "catalog_company",
    "catalog_person",
  ],
  "hikari-episodes": [
    "episode_sources",
    "catalog_episode",
    "catalog_season",
  ],
  "hikari-public-read": [
    "public_episode_projection",
    "public_anime_alias_projection",
    "public_anime_projection",
  ],
};

export const TURSO_BUDGET_DISCLAIMER =
  "Estimativas de planejamento offline — NÃO garantem a cota exata cobrada pelo Turso. O consumo real depende do tamanho efetivo das tabelas existentes, triggers, índices, FTS5, backup lógico e comportamento interno de cobrança do libSQL/Turso.";

export interface OfflineBudgetLimits {
  maxEstimatedOps: number;
  maxRowsRead: number;
  maxRowsWritten: number;
  maxBatches: number;
  maxRetries: number;
}

// Conta Free: orçamento conservador COMPARTILHADO pelos quatro bancos.
// Reservamos pelo menos 30% da franquia de escrita e 90% da franquia de leitura
// para o uso normal do Hikari e para diferenças entre estimativa e cobrança real.
export const DEFAULT_BUDGET_LIMITS: OfflineBudgetLimits = {
  maxEstimatedOps: 60_000_000,
  maxRowsRead: 50_000_000,
  maxRowsWritten: 7_000_000,
  maxBatches: 50_000,
  maxRetries: 3,
};

type BudgetLimitKey = keyof OfflineBudgetLimits;

function resolveOfflineBudgetLimits(overrides: Partial<OfflineBudgetLimits> = {}): {
  limits: OfflineBudgetLimits;
  violations: string[];
} {
  const requested: OfflineBudgetLimits = {
    ...DEFAULT_BUDGET_LIMITS,
    ...overrides,
  };
  const limits = { ...requested };
  const violations: string[] = [];

  for (const key of Object.keys(DEFAULT_BUDGET_LIMITS) as BudgetLimitKey[]) {
    const value = requested[key];
    const ceiling = DEFAULT_BUDGET_LIMITS[key];
    if (!Number.isSafeInteger(value) || value < 0) {
      violations.push(`${key} deve ser um inteiro não negativo.`);
      limits[key] = ceiling;
    } else if (value > ceiling) {
      violations.push(`${key} solicitado (${value}) excede o teto Free conservador (${ceiling}).`);
      limits[key] = ceiling;
    }
  }

  return { limits, violations };
}

// Leituras adicionais do dump lógico que não fazem parte das tabelas de conteúdo.
// As chaves são obrigatoriamente qualificadas por banco para evitar misturar contagens.
export const BACKUP_ONLY_ROW_COUNT_REQUIREMENTS: ReadonlyArray<{
  db: FourDbLogicalName;
  table: string;
}> = [
  { db: "hikari-catalog-principal", table: "_turso_migrations" },
  { db: "hikari-catalog-principal", table: "turso_sync_state" },
  { db: "hikari-catalog-principal", table: "catalog_anime_fts" },
  { db: "hikari-entities", table: "_turso_migrations" },
  { db: "hikari-episodes", table: "_turso_migrations" },
  { db: "hikari-episodes", table: "turso_sync_state" },
  { db: "hikari-public-read", table: "_turso_migrations" },
];

export interface BatchConfig {
  batchSize: number;
  maxStatementsPerBatch: number;
  maxParamsPerBatch: number;
  maxPayloadBytesPerBatch: number;
}

export const DEFAULT_BATCH_CONFIG: BatchConfig = {
  // Larger target reduces request count; parameter and payload caps still bound every batch.
  batchSize: 125,
  maxStatementsPerBatch: 150,
  maxParamsPerBatch: 900,
  maxPayloadBytesPerBatch: 256 * 1024, // conservative 256 KiB per HTTP batch request
};

export interface OfflineArtifactInputs {
  catalogPath: string;
  entitiesPath: string;
  episodesPath: string;
  workDir?: string;
  keepStagingDbs?: boolean;
  strictExpectedCounts?: boolean;
  now?: () => Date;
}

export interface StudioCompanyMergeEntry {
  entity: "studio" | "company";
  normalizedName: string;
  canonicalId: string;
  mergedIds: string[];
  originalNames: string[];
}

export interface OfflineValidationCounts {
  catalog: {
    animes: number;
    aliases: number;
    idAliases: number;
    total: number;
  };
  entities: {
    characters: number;
    people: number;
    studios: number;
    companies: number;
    animeCharacters: number;
    characterVoiceActors: number;
    animeStaff: number;
    animeStudios: number;
    animeCompanies: number;
    total: number;
  };
  episodes: {
    seasons: number;
    episodes: number;
    rawAuditKitsuEpisodes: number;
    totalNormalized: number;
  };
  publicRead: {
    publicAnimeProjection: number;
    publicAnimeAliasProjection: number;
    publicEpisodeProjection: number;
    total: number;
  };
}

export interface OfflinePreparationReport {
  version: 1;
  mode: "PREPARE";
  generatedAt: string;
  zeroTursoAccessConfirmed: true;
  zeroExternalRequestsConfirmed: true;
  kitsuEpisodesRawAuditImported: false;
  targetDatabases: readonly FourDbLogicalName[];
  artifacts: {
    catalog: {
      inputPath: string;
      zipValidation: VerifiedZipResult | null;
      manifestVersion: number;
      manifestGeneratedAt: string;
      sha256: string;
      animeRecords: number;
    };
    entities: {
      inputPath: string;
      zipValidation: VerifiedZipResult | null;
      manifestVersion: number;
      manifestGeneratedAt: string;
      files: Record<EntityFileName, { file: string; sha256: string; records: number }>;
    };
    episodes: {
      inputPath: string;
      zipValidation: VerifiedZipResult | null;
      manifestVersion: number;
      manifestGeneratedAt: string;
      files: Record<EpisodeFileName, { file: string; sha256: string; records: number }>;
      rawAuditNote: string;
    };
  };
  sourceFingerprintSha256: string;
  datasetHashes: Record<string, string>;
  counts: OfflineValidationCounts;
  expectedCountsCheck: {
    strict: boolean;
    matchesExpected: boolean;
    mismatches: string[];
  };
  deduplication: {
    identicalDuplicatesSkipped: Record<string, number>;
    studioNameMerges: StudioCompanyMergeEntry[];
    companyNameMerges: StudioCompanyMergeEntry[];
    remappedAnimeStudioRows: number;
    remappedAnimeCompanyRows: number;
    dedupedAnimeStudioCollisions: number;
    dedupedAnimeCompanyCollisions: number;
  };
  anomalies: {
    missingEpisodeAirdates: number;
    missingEpisodeSynopses: number;
    missingEpisodeTitles: number;
    quarantinedEpisodeRecords: Array<{ id: string; animeId: string; seasonNumber: number; number: number; reason: string }>;
    quarantinedSeasonRecords: Array<{ animeId: string; number: number; reason: string }>;
    excludedAnimeFromEpisodeStaging: Array<{ animeId: string; seasons: number; episodes: number }>;
    duplicateMalIdsAcrossAnimes: Array<{ malId: number; animeIds: string[] }>;
    duplicateAnilistIdsAcrossAnimes: Array<{ anilistId: number; animeIds: string[] }>;
    warnings: string[];
  };
  integrityErrors: string[];
  staging: {
    workDir: string;
    keptOnDisk: boolean;
    catalogDbPath: string | null;
    entitiesDbPath: string | null;
    episodesDbPath: string | null;
    publicReadDbPath: string | null;
    sqliteIntegrityChecks: Record<FourDbLogicalName, string>;
    fts5: {
      integrityCheck: string;
      indexedRows: number;
      expectedRows: number;
      triggersBefore: string[];
      triggersAfter: string[];
      triggersExactMatch: boolean;
      aliasTriggerRebuildsAvoided: number;
      prematureAnimeInsertBuildsAvoided: number;
    };
  };
  publicReadPolicy: {
    sourceCount: 0;
    hasPlayableSource: 0;
    derivedStrictlyFromOfflineStaging: true;
  };
  ok: boolean;
}

export interface TableOperationEstimate {
  db: FourDbLogicalName;
  table: string;
  rowsToDelete: number;
  rowsToInsert: number;
  indexCount: number;
  estimatedRowsRead: number;
  estimatedRowsWritten: number;
  estimatedIndexWriteAmplification: number;
  estimatedBatches: number;
}

export interface DatabaseOperationEstimate {
  rowsToDelete: number;
  rowsToInsert: number;
  estimatedRowsRead: number;
  estimatedRowsWritten: number;
  estimatedIndexWriteAmplification: number;
  estimatedLogicalBackupReads: number;
  estimatedRowsReadWithLogicalBackup: number;
  estimatedRowsWrittenWithIndexReserve: number;
  estimatedTotalOpsWithLogicalBackup: number;
}

export interface OfflineDryRunPlan {
  version: 1;
  mode: "DRY_RUN";
  generatedAt: string;
  disclaimer: string;
  zeroTursoAccessConfirmed: true;
  zeroExternalRequestsConfirmed: true;
  sourceFingerprintSha256: string;
  batchConfig: BatchConfig;
  budgetLimits: OfflineBudgetLimits;
  assumedExistingRowsPerTable: Record<string, number>;
  executionOrder: Record<FourDbLogicalName, { deleteOrder: readonly string[]; insertOrder: readonly string[] }>;
  preservationRules: {
    preservedObjects: readonly string[];
    preservedControlTables: readonly string[];
    syncStateCleared: false;
    episodeSourcesAuthorizedToDeleteOnFullReplace: true;
  };
  tableEstimates: TableOperationEstimate[];
  batchEstimate: {
    method: "exact_staging_statement_split" | "conservative_max_row_fallback";
    insertBatchesByTable: Record<string, number>;
    resetTransactions: number;
    fts5OverheadOperations: number;
  };
  databaseEstimates: Record<FourDbLogicalName, DatabaseOperationEstimate>;
  fts5Plan: {
    strategy: "drop_6_triggers_bulk_load_single_rebuild_restore_verify";
    triggersPreserved: readonly TursoSearchTriggerName[];
    estimatedSinglePassReads: number;
    estimatedSinglePassWrites: number;
    existingFtsRowsDeleted: number;
    estimatedVerificationReads: number;
    naiveTriggerReadsAvoided: number;
    naiveTriggerWritesAvoided: number;
  };
  backupAudit: {
    currentLogicalDumpMethod: "src/lib/kitsu-import/backup-restore.server.ts#exportDatabaseLogicalDump";
    estimatedLogicalBackupReads: number;
    backupOnlyRowCounts: Record<string, number>;
    pitrEvaluation: string;
    backupExecutedNow: false;
  };
  totals: {
    rowsToDelete: number;
    rowsToInsert: number;
    estimatedRowsRead: number;
    estimatedRowsReadWithLogicalBackup: number;
    estimatedRowsWritten: number;
    estimatedRowsWrittenWithIndexReserve: number;
    estimatedIndexWriteAmplification: number;
    estimatedFts5Reads: number;
    estimatedFts5Writes: number;
    estimatedLogicalBackupReads: number;
    estimatedTotalOpsWithoutBackup: number;
    estimatedTotalOpsWithLogicalBackup: number;
    estimatedTotalBatches: number;
  };
  risksAndBlockers: string[];
  missingExistingRowCountTables: string[];
  maxSerializedRowBytesByTable: Record<string, number>;
  missingPayloadEstimateTables: string[];
  oversizedPayloadEstimateTables: string[];
  missingExactBatchEstimateTables: string[];
  executionApprovalEligible: boolean;
  budgetExceeded: boolean;
  ok: boolean;
}

export interface OfflineImportCheckpoint {
  version: 3;
  runId: string;
  sourceFingerprintSha256: string;
  batchPlanSha256: string | null;
  completedTablePlanSha256: Record<string, string>;
  targetDb: FourDbLogicalName | null;
  currentTable: string | null;
  lastConfirmedBatch: number;
  confirmedRowsByTable: Record<string, number>;
  completedTables: string[];
  failedBatches: Array<{
    db: FourDbLogicalName;
    table: string;
    batchIndex: number;
    error: string;
    classification: ErrorClassification;
    timestamp: string;
    resolution?: "committed" | "not_committed";
  }>;
  /**
   * Write-ahead marker persisted BEFORE sending a remote batch.
   * On restart, the executor must reconcile this exact batch before replaying it.
   */
  /** Databases whose content reset transaction has been confirmed before any insert begins. */
  resetCompletedDbs?: FourDbLogicalName[];
  /** True only after all four reset transactions are durably checkpointed. */
  resetPhaseCompleted?: boolean;
  pendingBatch?: {
    db: FourDbLogicalName;
    table: string;
    batchIndex: number;
    batchId: string;
    batchPlanSha256: string;
    rowCount: number;
    preparedAt: string;
  } | null;
  state: "initialized" | "running" | "paused_error" | "paused_ambiguous" | "circuit_open" | "completed";
  totalBatchesExecuted: number;
  totalRowsWritten: number;
  totalRetriesUsed: number;
  consecutiveFailures: number;
  startedAt: string;
  updatedAt: string;
}

export type ErrorClassification = "transient" | "ambiguous" | "permanent";

export interface RealExecutionAuthorizationRequest {
  mode: OfflineImportMode;
  confirm?: boolean;
  confirmFourDbs?: string;
  explicitAuthorization?: string;
  backupManifest?: {
    verifiedAt?: string;
    dbs?: Record<string, { sha256?: string; verified?: boolean }>;
  } | null;
  approvedLimits?: Partial<OfflineBudgetLimits> | null;
  plan?: OfflineDryRunPlan | null;
  env?: Record<string, string | undefined>;
  targetUrls?: Partial<Record<FourDbLogicalName, string | undefined>>;
  unlockAuditLock?: boolean;
}

export interface AuthorizationCheckResult {
  allowed: boolean;
  auditLockActive: boolean;
  blockers: string[];
  passedChecks: string[];
}

export class OfflineExecutionBlockedError extends Error {
  public readonly blockers: string[];
  public readonly passedChecks: string[];

  constructor(blockers: string[], passedChecks: string[]) {
    super(`Execução real bloqueada (${blockers.length} pendência(s)): ${blockers.join(" | ")}`);
    this.name = "OfflineExecutionBlockedError";
    this.blockers = blockers;
    this.passedChecks = passedChecks;
  }
}

export class CircuitBreakerOpenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CircuitBreakerOpenError";
  }
}

// -----------------------------------------------------------------------------
// Pure local schemas matching the real four Turso databases (read-only mirror)
// -----------------------------------------------------------------------------

const CATALOG_PRIMARY_LOCAL_SCHEMA_SQL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS "_turso_migrations" (
    "version" INTEGER NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "applied_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  )`,
  `CREATE TABLE IF NOT EXISTS "turso_sync_state" (
    "entity" TEXT NOT NULL PRIMARY KEY,
    "cursor_ts" TEXT,
    "cursor_id" TEXT,
    "status" TEXT NOT NULL DEFAULT 'idle',
    "last_run_started_at" TEXT,
    "last_run_finished_at" TEXT,
    "total_inserted" INTEGER NOT NULL DEFAULT 0,
    "total_updated" INTEGER NOT NULL DEFAULT 0,
    "total_skipped" INTEGER NOT NULL DEFAULT 0,
    "total_failed" INTEGER NOT NULL DEFAULT 0,
    "last_error" TEXT,
    "updated_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  )`,
  `CREATE TABLE IF NOT EXISTS "catalog_anime" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "title" TEXT NOT NULL,
    "anilistId" INTEGER,
    "malId" INTEGER,
    "kitsuId" INTEGER,
    "titleRomaji" TEXT,
    "titleEnglish" TEXT,
    "titleNative" TEXT,
    "cover" TEXT,
    "banner" TEXT,
    "synopsis" TEXT,
    "format" TEXT,
    "status" TEXT,
    "episodesCount" INTEGER,
    "year" INTEGER,
    "season" TEXT,
    "genres" TEXT NOT NULL DEFAULT '[]',
    "trailerId" TEXT,
    "title_norm" TEXT NOT NULL DEFAULT '',
    "search_blob" TEXT NOT NULL DEFAULT '',
    "hidden" INTEGER NOT NULL DEFAULT 0 CHECK ("hidden" IN (0, 1)),
    "show_in_recent" INTEGER NOT NULL DEFAULT 1 CHECK ("show_in_recent" IN (0, 1)),
    "score" INTEGER,
    "popularity" INTEGER,
    "trending" INTEGER,
    "country_of_origin" TEXT,
    "archived_at" TEXT,
    "episode_history" INTEGER NOT NULL DEFAULT 0 CHECK ("episode_history" IN (0, 1)),
    "duplicate_of_id" TEXT,
    "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  )`,
  `CREATE TABLE IF NOT EXISTS "anime_alias" (
    "anime_id" TEXT NOT NULL,
    "alias" TEXT NOT NULL,
    "alias_norm" TEXT NOT NULL,
    PRIMARY KEY ("anime_id", "alias_norm"),
    FOREIGN KEY ("anime_id") REFERENCES "catalog_anime" ("id") ON DELETE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS "catalog_anime_id_alias" (
    "old_id" TEXT NOT NULL PRIMARY KEY,
    "current_id" TEXT NOT NULL,
    "anilist_id" INTEGER,
    "mal_id" INTEGER,
    "kitsu_id" INTEGER,
    "title_norm" TEXT NOT NULL DEFAULT '',
    "format" TEXT,
    "year" INTEGER,
    "is_dubbed" INTEGER NOT NULL DEFAULT 0 CHECK ("is_dubbed" IN (0, 1)),
    "created_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    "updated_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  )`,
  // Indexes matching TURSO_CATALOG_PRIMARY_EXPECTED_INDEXES (20 indexes)
  `CREATE INDEX IF NOT EXISTS "catalog_anime_anilist_idx" ON "catalog_anime" ("anilistId")`,
  `CREATE INDEX IF NOT EXISTS "catalog_anime_mal_idx" ON "catalog_anime" ("malId")`,
  `CREATE INDEX IF NOT EXISTS "catalog_anime_kitsu_idx" ON "catalog_anime" ("kitsuId")`,
  `CREATE INDEX IF NOT EXISTS "catalog_anime_title_norm_idx" ON "catalog_anime" ("title_norm")`,
  `CREATE INDEX IF NOT EXISTS "idx_catalog_anime_hidden" ON "catalog_anime" ("hidden")`,
  `CREATE INDEX IF NOT EXISTS "catalog_anime_active_idx" ON "catalog_anime" ("archived_at", "hidden")`,
  `CREATE INDEX IF NOT EXISTS "idx_catalog_anime_popularity" ON "catalog_anime" ("popularity" DESC)`,
  `CREATE INDEX IF NOT EXISTS "idx_catalog_anime_trending" ON "catalog_anime" ("trending" DESC)`,
  `CREATE INDEX IF NOT EXISTS "idx_catalog_anime_score" ON "catalog_anime" ("score" DESC)`,
  `CREATE INDEX IF NOT EXISTS "idx_catalog_anime_season_year" ON "catalog_anime" ("season", "year")`,
  `CREATE INDEX IF NOT EXISTS "catalog_anime_year_upper_season_active_idx" ON "catalog_anime" ("year", upper("season"), "archived_at", "hidden")`,
  `CREATE INDEX IF NOT EXISTS "catalog_anime_country_of_origin_idx" ON "catalog_anime" ("country_of_origin")`,
  `CREATE INDEX IF NOT EXISTS "catalog_anime_duplicate_of_id_idx" ON "catalog_anime" ("duplicate_of_id")`,
  `CREATE INDEX IF NOT EXISTS "catalog_anime_updated_id_idx" ON "catalog_anime" ("updatedAt", "id")`,
  `CREATE INDEX IF NOT EXISTS "idx_catalog_anime_id_alias_current_id" ON "catalog_anime_id_alias" ("current_id")`,
  `CREATE INDEX IF NOT EXISTS "idx_catalog_anime_id_alias_anilist_dub" ON "catalog_anime_id_alias" ("anilist_id", "is_dubbed")`,
  `CREATE INDEX IF NOT EXISTS "idx_catalog_anime_id_alias_mal_dub" ON "catalog_anime_id_alias" ("mal_id", "is_dubbed")`,
  `CREATE INDEX IF NOT EXISTS "idx_catalog_anime_id_alias_kitsu_dub" ON "catalog_anime_id_alias" ("kitsu_id", "is_dubbed")`,
  `CREATE INDEX IF NOT EXISTS "idx_catalog_anime_id_alias_identity_attr" ON "catalog_anime_id_alias" ("title_norm", "format", "year", "is_dubbed")`,
  `CREATE INDEX IF NOT EXISTS "anime_alias_norm_idx" ON "anime_alias" ("alias_norm")`,
  TURSO_EXPECTED_FTS5_TABLE_SQL,
  ...TURSO_EXPECTED_SEARCH_TRIGGERS.map((name) => TURSO_EXPECTED_TRIGGER_SQL_DEFINITIONS[name]),
];

const EPISODES_LOCAL_SCHEMA_SQL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS "_turso_migrations" (
    "version" INTEGER NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "applied_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  )`,
  `CREATE TABLE IF NOT EXISTS "turso_sync_state" (
    "entity" TEXT NOT NULL PRIMARY KEY,
    "cursor_ts" TEXT,
    "cursor_id" TEXT,
    "status" TEXT NOT NULL DEFAULT 'idle',
    "last_run_started_at" TEXT,
    "last_run_finished_at" TEXT,
    "total_inserted" INTEGER NOT NULL DEFAULT 0,
    "total_updated" INTEGER NOT NULL DEFAULT 0,
    "total_skipped" INTEGER NOT NULL DEFAULT 0,
    "total_failed" INTEGER NOT NULL DEFAULT 0,
    "last_error" TEXT,
    "updated_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  )`,
  `CREATE TABLE IF NOT EXISTS "catalog_season" (
    "animeId" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "title" TEXT,
    "position" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    PRIMARY KEY ("animeId", "number")
  )`,
  `CREATE TABLE IF NOT EXISTS "catalog_episode" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "animeId" TEXT NOT NULL,
    "seasonNumber" INTEGER NOT NULL DEFAULT 1,
    "number" INTEGER NOT NULL,
    "title" TEXT,
    "duration" TEXT,
    "synopsis" TEXT,
    "videoUrl" TEXT,
    "videoUrl2" TEXT,
    "videoUrl3" TEXT,
    "videoUrl4" TEXT,
    "videoUrl5" TEXT,
    "audio" TEXT CHECK ("audio" IS NULL OR "audio" IN ('sub', 'dub')),
    "opening_start_seconds" INTEGER,
    "opening_end_seconds" INTEGER,
    "badge_lancamento" INTEGER NOT NULL DEFAULT 0 CHECK ("badge_lancamento" IN (0, 1)),
    "badge_novo" INTEGER NOT NULL DEFAULT 0 CHECK ("badge_novo" IN (0, 1)),
    "badge_final" INTEGER NOT NULL DEFAULT 0 CHECK ("badge_final" IN (0, 1)),
    "published" INTEGER NOT NULL DEFAULT 1 CHECK ("published" IN (0, 1)),
    "publishedAt" TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    UNIQUE ("animeId", "seasonNumber", "number")
  )`,
  `CREATE TABLE IF NOT EXISTS "episode_sources" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "episode_id" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "external_id" TEXT NOT NULL DEFAULT '',
    "lang" TEXT NOT NULL DEFAULT 'sub',
    "quality" TEXT,
    "priority" INTEGER NOT NULL DEFAULT 0,
    "status" TEXT NOT NULL DEFAULT 'active',
    "fail_count" INTEGER NOT NULL DEFAULT 0,
    "last_checked_at" TEXT,
    "name_path" TEXT,
    "url_path" TEXT,
    "img_url" TEXT,
    "page_url" TEXT,
    "direct_url" TEXT,
    "resolved_at" TEXT,
    "created_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  )`,
  `CREATE INDEX IF NOT EXISTS "catalog_season_anime_position_idx" ON "catalog_season" ("animeId", "position")`,
  `CREATE INDEX IF NOT EXISTS "catalog_episode_animeId_idx" ON "catalog_episode" ("animeId")`,
  `CREATE INDEX IF NOT EXISTS "catalog_episode_published_recent_idx" ON "catalog_episode" ("published", "publishedAt" DESC, "createdAt" DESC)`,
  `CREATE INDEX IF NOT EXISTS "catalog_episode_updated_id_idx" ON "catalog_episode" ("updatedAt", "id")`,
  `CREATE INDEX IF NOT EXISTS "catalog_episode_pub_anime_order_idx" ON "catalog_episode" ("published", "animeId", "seasonNumber", "number")`,
  `CREATE INDEX IF NOT EXISTS "catalog_episode_pub_jday_anime_idx" ON "catalog_episode" ("published", substr("publishedAt", 1, 10), "animeId")`,
  `CREATE INDEX IF NOT EXISTS "episode_sources_ep" ON "episode_sources" ("episode_id", "priority")`,
  `CREATE INDEX IF NOT EXISTS "episode_sources_ep_lang_prio_idx" ON "episode_sources" ("episode_id", "lang", "priority", "created_at")`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "episode_sources_ep_prov_lang_url_uidx" ON "episode_sources" ("episode_id", "provider", "lang", "url_path") WHERE "url_path" IS NOT NULL AND "url_path" <> ''`,
  `CREATE INDEX IF NOT EXISTS "episode_sources_ep_lang_status_idx" ON "episode_sources" ("episode_id", "lang", "status")`,
];

const PUBLIC_READ_LOCAL_SCHEMA_SQL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS "_turso_migrations" (
    "version" INTEGER NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "applied_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  )`,
  `CREATE TABLE IF NOT EXISTS "public_anime_projection" (
    "anime_id" TEXT NOT NULL PRIMARY KEY,
    "title" TEXT NOT NULL,
    "title_romaji" TEXT,
    "title_english" TEXT,
    "title_native" TEXT,
    "cover" TEXT,
    "banner" TEXT,
    "synopsis" TEXT,
    "format" TEXT,
    "status" TEXT,
    "episodes_count" INTEGER,
    "year" INTEGER,
    "season" TEXT,
    "genres" TEXT NOT NULL DEFAULT '[]',
    "score" INTEGER,
    "popularity" INTEGER,
    "trending" INTEGER,
    "hidden" INTEGER NOT NULL DEFAULT 0 CHECK ("hidden" IN (0, 1)),
    "archived_at" TEXT,
    "country_of_origin" TEXT,
    "duplicate_of_id" TEXT,
    "published_episode_count" INTEGER NOT NULL DEFAULT 0,
    "first_episode_published_at" TEXT,
    "latest_episode_published_at" TEXT,
    "updated_at" TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS "public_episode_projection" (
    "episode_id" TEXT NOT NULL PRIMARY KEY,
    "anime_id" TEXT NOT NULL,
    "season_number" INTEGER NOT NULL,
    "episode_number" INTEGER NOT NULL,
    "title" TEXT,
    "audio" TEXT CHECK ("audio" IS NULL OR "audio" IN ('sub', 'dub')),
    "published" INTEGER NOT NULL DEFAULT 1 CHECK ("published" IN (0, 1)),
    "published_at" TEXT,
    "badge_lancamento" INTEGER NOT NULL DEFAULT 0 CHECK ("badge_lancamento" IN (0, 1)),
    "badge_novo" INTEGER NOT NULL DEFAULT 0 CHECK ("badge_novo" IN (0, 1)),
    "badge_final" INTEGER NOT NULL DEFAULT 0 CHECK ("badge_final" IN (0, 1)),
    "source_count" INTEGER NOT NULL DEFAULT 0,
    "has_playable_source" INTEGER NOT NULL DEFAULT 0 CHECK ("has_playable_source" IN (0, 1)),
    "updated_at" TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS "public_anime_alias_projection" (
    "old_id" TEXT NOT NULL PRIMARY KEY,
    "current_id" TEXT,
    "anilist_id" INTEGER,
    "mal_id" INTEGER,
    "kitsu_id" INTEGER,
    "title_norm" TEXT,
    "format" TEXT,
    "year" INTEGER,
    "is_dubbed" INTEGER NOT NULL DEFAULT 0 CHECK ("is_dubbed" IN (0, 1))
  )`,
  `CREATE INDEX IF NOT EXISTS "public_anime_projection_popularity_idx" ON "public_anime_projection" ("popularity" DESC)`,
  `CREATE INDEX IF NOT EXISTS "public_anime_projection_trending_idx" ON "public_anime_projection" ("trending" DESC)`,
  `CREATE INDEX IF NOT EXISTS "public_anime_projection_season_year_idx" ON "public_anime_projection" ("season", "year")`,
  `CREATE INDEX IF NOT EXISTS "public_anime_projection_updated_idx" ON "public_anime_projection" ("updated_at" DESC, "anime_id")`,
  `CREATE INDEX IF NOT EXISTS "public_episode_projection_anime_order_idx" ON "public_episode_projection" ("anime_id", "season_number", "episode_number")`,
  `CREATE INDEX IF NOT EXISTS "public_episode_projection_recent_idx" ON "public_episode_projection" ("published", "published_at" DESC, "episode_id")`,
  `CREATE INDEX IF NOT EXISTS "public_episode_projection_playable_idx" ON "public_episode_projection" ("anime_id", "published", "has_playable_source")`,
  `CREATE INDEX IF NOT EXISTS "public_anime_alias_projection_current_idx" ON "public_anime_alias_projection" ("current_id")`,
  `CREATE INDEX IF NOT EXISTS "public_anime_alias_projection_anilist_idx" ON "public_anime_alias_projection" ("anilist_id")`,
  `CREATE INDEX IF NOT EXISTS "public_anime_alias_projection_mal_idx" ON "public_anime_alias_projection" ("mal_id")`,
  `CREATE INDEX IF NOT EXISTS "public_anime_alias_projection_kitsu_idx" ON "public_anime_alias_projection" ("kitsu_id")`,
];

export async function initializeLocalFourDbSchemas(clients: Record<FourDbLogicalName, Client>): Promise<void> {
  // Catalog
  for (const sql of CATALOG_PRIMARY_LOCAL_SCHEMA_SQL) {
    await clients["hikari-catalog-principal"].execute(sql);
  }
  await clients["hikari-catalog-principal"].execute({
    sql: 'INSERT OR IGNORE INTO "_turso_migrations" ("version", "name") VALUES (5, ?)',
    args: ["0005_turso_catalog_primary_core"],
  });

  // Entities (reuses exact DDL from src/lib/turso-entities-schema.server.ts)
  await clients["hikari-entities"].execute(`CREATE TABLE IF NOT EXISTS "_turso_migrations" (
    "version" INTEGER NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "applied_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  )`);
  for (const migration of TURSO_ENTITIES_MIGRATIONS) {
    for (const stmt of migration.statements) {
      await clients["hikari-entities"].execute(stmt);
    }
    await clients["hikari-entities"].execute({
      sql: 'INSERT OR IGNORE INTO "_turso_migrations" ("version", "name") VALUES (?, ?)',
      args: [migration.version, migration.name],
    });
  }

  // Episodes
  for (const sql of EPISODES_LOCAL_SCHEMA_SQL) {
    await clients["hikari-episodes"].execute(sql);
  }
  await clients["hikari-episodes"].execute({
    sql: 'INSERT OR IGNORE INTO "_turso_migrations" ("version", "name") VALUES (3, ?)',
    args: ["0003_turso_catalog_additional_indexes"],
  });

  // Public Read
  for (const sql of PUBLIC_READ_LOCAL_SCHEMA_SQL) {
    await clients["hikari-public-read"].execute(sql);
  }
  await clients["hikari-public-read"].execute({
    sql: 'INSERT OR IGNORE INTO "_turso_migrations" ("version", "name") VALUES (1, ?)',
    args: ["0001_public_read_projection"],
  });
}

// -----------------------------------------------------------------------------
// FTS5 single-pass rebuild with guaranteed preservation of all 6 triggers
// -----------------------------------------------------------------------------

export interface Fts5RebuildReport {
  triggersBefore: string[];
  triggersAfter: string[];
  triggersExactMatch: boolean;
  integrityCheck: string;
  indexedRows: number;
  expectedRows: number;
}

export async function runWithCatalogTriggersSuspendedAndRebuildFts5(
  catalogClient: Client,
  bulkLoadFn: () => Promise<void>,
  options: { simulateErrorAfterDrop?: boolean } = {},
): Promise<Fts5RebuildReport> {
  const triggerRows = await catalogClient.execute(
    `SELECT "name", "sql" FROM "sqlite_master" WHERE "type" = 'trigger' ORDER BY "name"`,
  );
  const capturedTriggers = new Map<string, string>();
  for (const row of triggerRows.rows) {
    const name = String(row.name ?? "");
    const sql = String(row.sql ?? "");
    if (name && sql) capturedTriggers.set(name, sql);
  }

  const triggersBefore = Array.from(capturedTriggers.keys()).sort();
  for (const expectedName of TURSO_EXPECTED_SEARCH_TRIGGERS) {
    const captured = capturedTriggers.get(expectedName);
    if (!captured) {
      throw new Error(`Trigger FTS5 obrigatório ausente em hikari-catalog-principal: ${expectedName}`);
    }
    const normCaptured = normalizeSqliteObjectSql(captured);
    const normExpected = normalizeSqliteObjectSql(TURSO_EXPECTED_TRIGGER_SQL_DEFINITIONS[expectedName]);
    if (normCaptured !== normExpected) {
      throw new Error(`Definição SQL divergente para trigger ${expectedName}.`);
    }
  }

  let primaryError: unknown = null;
  const triggerRestoreErrors: Array<{ trigger: string; error: unknown }> = [];
  let integrityCheck = "not_run";
  let indexedRows = 0;
  let expectedRows = 0;

  try {
    // 1) Drop the 6 triggers temporarily to avoid 71,446+ alias-triggered rebuilds.
    for (const name of TURSO_EXPECTED_SEARCH_TRIGGERS) {
      await catalogClient.execute(`DROP TRIGGER IF EXISTS "${name}"`);
    }

    if (options.simulateErrorAfterDrop) {
      throw new Error("SIMULATED_MID_LOAD_FAILURE");
    }

    // 2) Perform controlled bulk load (caller must NOT drop _turso_migrations or turso_sync_state).
    await bulkLoadFn();

    // 3) Single-pass FTS5 rebuild directly from loaded catalog_anime + anime_alias.
    await catalogClient.execute(`DELETE FROM "catalog_anime_fts"`);
    await catalogClient.execute(
      `INSERT INTO "catalog_anime_fts" ("anime_id", "combined_text")
       SELECT a."id", ${TURSO_FTS5_COMBINED_TEXT_EXPR}
       FROM "catalog_anime" a`,
    );

    // 4) Run FTS5 integrity-check once at the end.
    await catalogClient.execute(`INSERT INTO "catalog_anime_fts"("catalog_anime_fts") VALUES('integrity-check')`);
    integrityCheck = "ok";

    const ftsCountRes = await catalogClient.execute(`SELECT COUNT(*) AS cnt FROM "catalog_anime_fts"`);
    const animeCountRes = await catalogClient.execute(`SELECT COUNT(*) AS cnt FROM "catalog_anime"`);
    indexedRows = Number(ftsCountRes.rows[0]?.cnt ?? 0);
    expectedRows = Number(animeCountRes.rows[0]?.cnt ?? 0);
    if (indexedRows !== expectedRows) {
      throw new Error(`Contagem FTS5 divergente: fts=${indexedRows}, animes=${expectedRows}.`);
    }
  } catch (err) {
    primaryError = err;
  } finally {
    // Attempt every trigger restoration even if one CREATE TRIGGER fails.
    for (const name of TURSO_EXPECTED_SEARCH_TRIGGERS) {
      const sqlToRestore = capturedTriggers.get(name) ?? TURSO_EXPECTED_TRIGGER_SQL_DEFINITIONS[name];
      try {
        await catalogClient.execute(sqlToRestore);
      } catch (restoreError) {
        triggerRestoreErrors.push({ trigger: name, error: restoreError });
      }
    }
  }

  // 6) Verify all 6 triggers exist with exact normalized SQL.
  const afterRows = await catalogClient.execute(
    `SELECT "name", "sql" FROM "sqlite_master" WHERE "type" = 'trigger' ORDER BY "name"`,
  );
  const afterMap = new Map<string, string>();
  for (const row of afterRows.rows) {
    afterMap.set(String(row.name ?? ""), String(row.sql ?? ""));
  }
  const triggersAfter = Array.from(afterMap.keys()).sort();
  let triggersExactMatch = triggersAfter.length === TURSO_EXPECTED_SEARCH_TRIGGERS.length;
  for (const expectedName of TURSO_EXPECTED_SEARCH_TRIGGERS) {
    const actualSql = afterMap.get(expectedName);
    if (!actualSql) {
      triggersExactMatch = false;
      continue;
    }
    if (
      normalizeSqliteObjectSql(actualSql) !==
      normalizeSqliteObjectSql(TURSO_EXPECTED_TRIGGER_SQL_DEFINITIONS[expectedName])
    ) {
      triggersExactMatch = false;
    }
  }

  if (primaryError && triggerRestoreErrors.length > 0) {
    const restoreSummary = triggerRestoreErrors
      .map(({ trigger, error }) => `${trigger}: ${error instanceof Error ? error.message : String(error)}`)
      .join("; ");
    throw new AggregateError(
      [primaryError, ...triggerRestoreErrors.map(({ error }) => error)],
      `Carga FTS5 falhou (${primaryError instanceof Error ? primaryError.message : String(primaryError)}) e houve falha ao restaurar triggers: ${restoreSummary}`,
    );
  }
  if (primaryError) {
    throw primaryError;
  }
  if (triggerRestoreErrors.length > 0) {
    const restoreSummary = triggerRestoreErrors
      .map(({ trigger, error }) => `${trigger}: ${error instanceof Error ? error.message : String(error)}`)
      .join("; ");
    throw new AggregateError(
      triggerRestoreErrors.map(({ error }) => error),
      `Falha ao restaurar ${triggerRestoreErrors.length} trigger(s) FTS5: ${restoreSummary}`,
    );
  }
  if (!triggersExactMatch) {
    throw new Error("Falha ao restaurar com exatidão os 6 triggers FTS5 originais.");
  }

  return {
    triggersBefore,
    triggersAfter,
    triggersExactMatch,
    integrityCheck,
    indexedRows,
    expectedRows,
  };
}

// -----------------------------------------------------------------------------
// Helpers: canonical serialization, safe hashing, validation
// -----------------------------------------------------------------------------

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, child]) => `${JSON.stringify(key)}:${stableJson(child)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value);
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function normalizeEntityName(name: string): string {
  // Match SQLite UNIQUE(name) semantics exactly (BINARY comparison by default).
  // Case-folding or trimming here would merge distinct Kitsu entities and lose data.
  return name;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isNullableInt(value: unknown): value is number | null {
  return value === null || value === undefined || (typeof value === "number" && Number.isSafeInteger(value));
}

function isBinaryFlag(value: unknown): value is 0 | 1 {
  return value === 0 || value === 1;
}

function safeManifestFileName(raw: unknown, label: string): string {
  if (!isNonEmptyString(raw)) {
    throw new Error(`Nome de arquivo inválido no manifesto (${label}).`);
  }
  if (raw.includes("/") || raw.includes("\\") || raw.includes("..") || raw.includes("\0")) {
    throw new Error(`Nome de arquivo inseguro no manifesto (${label}): ${raw}`);
  }
  return raw;
}

function readManifestJson(dir: string, label: string): Record<string, unknown> {
  const path = join(dir, "manifest.json");
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new Error(`manifest.json inválido em ${label}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`manifest.json de ${label} não é um objeto JSON.`);
  }
  return parsed as Record<string, unknown>;
}

function pickBestNullableString(existing: string | null, candidate: string | null): string | null {
  return existing && existing.trim() ? existing : candidate && candidate.trim() ? candidate : existing;
}

function pickCanonicalId(a: string, b: string): string {
  const aMatch = /^(\D*?)(\d+)$/.exec(a);
  const bMatch = /^(\D*?)(\d+)$/.exec(b);
  if (aMatch && bMatch && aMatch[1] === bMatch[1]) {
    const aNum = Number(aMatch[2]);
    const bNum = Number(bMatch[2]);
    if (Number.isSafeInteger(aNum) && Number.isSafeInteger(bNum) && aNum !== bNum) {
      return aNum < bNum ? a : b;
    }
  }
  return a.localeCompare(b) <= 0 ? a : b;
}

async function execBatchInChunks(
  client: Client,
  statements: InStatement[],
  chunkSize = 200,
): Promise<void> {
  for (let i = 0; i < statements.length; i += chunkSize) {
    await client.batch(statements.slice(i, i + chunkSize), "write");
  }
}

// -----------------------------------------------------------------------------
// Mode 1: Offline Preparation & Full Local Validation
// -----------------------------------------------------------------------------

interface CatalogJsonlLine {
  anime: CatalogAnimeRecord;
  aliases: CatalogAnimeAliasRecord[];
  idAliases: CatalogAnimeIdAliasRecord[];
  coverage?: Record<string, unknown>;
  warnings?: string[];
}

export async function prepareOfflineFourDbImport(
  inputs: OfflineArtifactInputs,
): Promise<OfflinePreparationReport> {
  const nowIso = (inputs.now ?? (() => new Date()))().toISOString();
  const strictExpectedCounts = inputs.strictExpectedCounts ?? true;
  const keepStagingDbs = inputs.keepStagingDbs ?? false;
  const workDir = inputs.workDir
    ? resolve(inputs.workDir)
    : mkdtempSync(join(tmpdir(), "hikari-kitsu-offline-"));
  mkdirSync(workDir, { recursive: true });
  const extractBaseDir = join(workDir, "extracted");
  mkdirSync(extractBaseDir, { recursive: true });

  const integrityErrors: string[] = [];
  const warnings: string[] = [];
  const identicalDuplicatesSkipped: Record<string, number> = {};
  const bumpDup = (key: string) => {
    identicalDuplicatesSkipped[key] = (identicalDuplicatesSkipped[key] ?? 0) + 1;
  };

  let catalogClient: Client | null = null;
  let entitiesClient: Client | null = null;
  let episodesClient: Client | null = null;
  let publicReadClient: Client | null = null;

  try {
    // 1. Resolve ZIPs or directories strictly locally
    const catalogResolved = resolveArtifactDirectory(inputs.catalogPath, extractBaseDir, "catalog");
    const entitiesResolved = resolveArtifactDirectory(inputs.entitiesPath, extractBaseDir, "entities");
    const episodesResolved = resolveArtifactDirectory(inputs.episodesPath, extractBaseDir, "episodes");

    // 2. Validate manifests
    const catalogManifest = readManifestJson(catalogResolved.dir, "catalog");
    if (catalogManifest.version !== 1) {
      throw new Error(`Versão inesperada no manifest de catálogo: ${String(catalogManifest.version)}`);
    }
    if (catalogManifest.paginationComplete !== true) {
      throw new Error("Artefato de catálogo não possui paginationComplete: true.");
    }
    if (Number(catalogManifest.unrecoveredFailures ?? 0) > 0) {
      throw new Error(`Artefato de catálogo possui falhas não recuperadas: ${String(catalogManifest.unrecoveredFailures)}`);
    }
    const catalogDataFile = safeManifestFileName(catalogManifest.dataFile, "catalog.dataFile");
    const catalogSha256Expected = String(catalogManifest.sha256 ?? "");
    const catalogExpectedAnimeCount = Number(catalogManifest.animeRecords ?? 0);
    if (!isPositiveSafeInt(catalogExpectedAnimeCount)) {
      throw new Error(`Contagem animeRecords inválida no manifest de catálogo: ${String(catalogManifest.animeRecords)}`);
    }

    const entitiesManifest = readManifestJson(entitiesResolved.dir, "entities");
    if (entitiesManifest.version !== 1) {
      throw new Error(`Versão inesperada no manifest de entidades: ${String(entitiesManifest.version)}`);
    }
    if (entitiesManifest.paginationComplete !== true) {
      throw new Error("Artefato de entidades não possui paginationComplete: true.");
    }
    if (Number(entitiesManifest.unrecoveredFailures ?? 0) > 0) {
      throw new Error(`Artefato de entidades possui falhas não recuperadas: ${String(entitiesManifest.unrecoveredFailures)}`);
    }
    const entitiesFilesManifest = entitiesManifest.files as Record<string, { file?: string; sha256?: string }> | undefined;
    const entitiesRecordsManifest = entitiesManifest.records as Record<string, number> | undefined;
    if (!entitiesFilesManifest || !entitiesRecordsManifest) {
      throw new Error("Manifest de entidades ausente de 'files' ou 'records'.");
    }

    const episodesManifest = readManifestJson(episodesResolved.dir, "episodes");
    const episodesManifestVersion = Number(episodesManifest.version);
    if (episodesManifestVersion !== 1 && episodesManifestVersion !== 2) {
      throw new Error(`Versão inesperada no manifest de episódios: ${String(episodesManifest.version)}`);
    }
    if (episodesManifest.paginationComplete !== true) {
      throw new Error("Artefato de episódios não possui paginationComplete: true.");
    }
    const manifestAnimeRecords = Number(episodesManifest.animeRecords ?? 0);
    const manifestExpectedAnimeCount = Number(episodesManifest.expectedAnimeCount ?? 0);
    const manifestAnimePagesFetched = Number(episodesManifest.animePagesFetched ?? 0);
    const manifestPagesFetched = Number(episodesManifest.pagesFetched ?? 0);
    if (!isPositiveSafeInt(manifestAnimeRecords)) {
      throw new Error(`Contagem animeRecords inválida no manifest de episódios: ${String(episodesManifest.animeRecords)}`);
    }
    if (
      episodesManifest.expectedAnimeCount != null &&
      (!isPositiveSafeInt(manifestExpectedAnimeCount) || manifestExpectedAnimeCount !== manifestAnimeRecords)
    ) {
      throw new Error(
        `Contagem esperada de animes incompatível no manifest de episódios: animeRecords=${manifestAnimeRecords}, expectedAnimeCount=${String(episodesManifest.expectedAnimeCount)}.`,
      );
    }
    if (episodesManifestVersion === 1 && episodesManifest.expectedAnimeCount == null) {
      throw new Error("Manifest de episódios v1 não informa expectedAnimeCount.");
    }
    if (!isPositiveSafeInt(manifestAnimePagesFetched) || !isPositiveSafeInt(manifestPagesFetched) || manifestPagesFetched < manifestAnimePagesFetched) {
      throw new Error("Manifest de episódios possui contagens de paginação inválidas.");
    }
    const unrecoveredFailures = Number(episodesManifest.unrecoveredFailures ?? 0);
    if (!Number.isSafeInteger(unrecoveredFailures) || unrecoveredFailures < 0 || unrecoveredFailures > 0) {
      throw new Error(`Artefato de episódios possui contagem inválida ou falhas não recuperadas: ${String(episodesManifest.unrecoveredFailures)}`);
    }
    if (episodesManifestVersion === 2) {
      if (episodesManifest.exportComplete !== true) {
        throw new Error("Artefato de episódios v2 não possui exportComplete: true.");
      }
      if (!Array.isArray(episodesManifest.failedAnime) || episodesManifest.failedAnime.length > 0) {
        throw new Error("Artefato de episódios v2 possui lista failedAnime ausente ou não vazia.");
      }
    }
    const episodesFilesManifest = episodesManifest.files as Record<string, { file?: string; sha256?: string }> | undefined;
    const episodesRecordsManifest = episodesManifest.records as Record<string, number> | undefined;
    if (!episodesFilesManifest || !episodesRecordsManifest) {
      throw new Error("Manifest de episódios ausente de 'files' ou 'records'.");
    }

    // 3. Load & validate CATALOG JSONL
    const animesById = new Map<string, CatalogAnimeRecord>();
    const animeFpById = new Map<string, string>();
    const kitsuIdToAnimeId = new Map<number, string>();
    const malIdToAnimeIds = new Map<number, string[]>();
    const anilistIdToAnimeIds = new Map<number, string[]>();
    const aliasesByKey = new Map<string, CatalogAnimeAliasRecord>();
    const aliasFpByKey = new Map<string, string>();
    const idAliasesByOldId = new Map<string, CatalogAnimeIdAliasRecord>();
    const idAliasFpByOldId = new Map<string, string>();

    const catalogJsonlRes = await streamAndVerifyJsonl<CatalogJsonlLine>(
      join(catalogResolved.dir, catalogDataFile),
      catalogSha256Expected,
      (line, lineNumber) => {
        const anime = line.anime;
        if (!anime || typeof anime !== "object" || !isNonEmptyString(anime.id) || !isNonEmptyString(anime.title)) {
          integrityErrors.push(`catalog-anime.jsonl:${lineNumber}: registro 'anime' sem id/title válidos.`);
          return;
        }
        if (!isPositiveSafeInt(anime.kitsuId)) {
          integrityErrors.push(`catalog-anime.jsonl:${lineNumber}: kitsuId inválido para ${anime.id}.`);
          return;
        }
        if (!Array.isArray(anime.genres) || !anime.genres.every((g) => typeof g === "string")) {
          integrityErrors.push(`catalog-anime.jsonl:${lineNumber}: genres inválido para ${anime.id}.`);
          return;
        }
        if (!isBinaryFlag(anime.hidden)) {
          integrityErrors.push(`catalog-anime.jsonl:${lineNumber}: hidden deve ser 0 ou 1 para ${anime.id}.`);
          return;
        }

        const animeFp = stableJson(anime);
        const existingFp = animeFpById.get(anime.id);
        if (existingFp !== undefined) {
          if (existingFp === animeFp) {
            bumpDup("catalog_anime");
          } else {
            integrityErrors.push(`ID duplicado conflitante em catalog_anime: ${anime.id} (linha ${lineNumber}).`);
          }
        } else {
          const prevOwner = kitsuIdToAnimeId.get(anime.kitsuId);
          if (prevOwner && prevOwner !== anime.id) {
            integrityErrors.push(
              `Conflito de kitsuId=${anime.kitsuId}: atribuído a ${prevOwner} e ${anime.id}.`,
            );
          } else {
            kitsuIdToAnimeId.set(anime.kitsuId, anime.id);
          }
          animesById.set(anime.id, anime);
          animeFpById.set(anime.id, animeFp);
          if (isPositiveSafeInt(anime.malId)) {
            const list = malIdToAnimeIds.get(anime.malId) ?? [];
            list.push(anime.id);
            malIdToAnimeIds.set(anime.malId, list);
          }
          if (isPositiveSafeInt(anime.anilistId)) {
            const list = anilistIdToAnimeIds.get(anime.anilistId) ?? [];
            list.push(anime.id);
            anilistIdToAnimeIds.set(anime.anilistId, list);
          }
        }

        if (!Array.isArray(line.aliases)) {
          integrityErrors.push(`catalog-anime.jsonl:${lineNumber}: campo 'aliases' ausente ou inválido.`);
        } else {
          for (const alias of line.aliases) {
            if (!alias || !isNonEmptyString(alias.anime_id) || !isNonEmptyString(alias.alias) || typeof alias.alias_norm !== "string") {
              integrityErrors.push(`catalog-anime.jsonl:${lineNumber}: alias inválido em ${anime.id}.`);
              continue;
            }
            const key = `${alias.anime_id}::${alias.alias_norm}`;
            const fp = stableJson(alias);
            const prev = aliasFpByKey.get(key);
            if (prev !== undefined) {
              if (prev === fp) bumpDup("anime_alias");
              else integrityErrors.push(`Alias conflitante para chave ${key}.`);
              continue;
            }
            aliasFpByKey.set(key, fp);
            aliasesByKey.set(key, alias);
          }
        }

        if (!Array.isArray(line.idAliases)) {
          integrityErrors.push(`catalog-anime.jsonl:${lineNumber}: campo 'idAliases' ausente ou inválido.`);
        } else {
          for (const idAlias of line.idAliases) {
            if (
              !idAlias ||
              !isNonEmptyString(idAlias.old_id) ||
              !isNonEmptyString(idAlias.current_id) ||
              !isPositiveSafeInt(idAlias.kitsu_id) ||
              !isBinaryFlag(idAlias.is_dubbed)
            ) {
              integrityErrors.push(`catalog-anime.jsonl:${lineNumber}: idAlias inválido em ${anime.id}.`);
              continue;
            }
            const fp = stableJson(idAlias);
            const prev = idAliasFpByOldId.get(idAlias.old_id);
            if (prev !== undefined) {
              if (prev === fp) bumpDup("catalog_anime_id_alias");
              else integrityErrors.push(`idAlias conflitante para old_id=${idAlias.old_id}.`);
              continue;
            }
            idAliasFpByOldId.set(idAlias.old_id, fp);
            idAliasesByOldId.set(idAlias.old_id, idAlias);
          }
        }
      },
      { label: `catalog/${catalogDataFile}` },
    );

    if (catalogJsonlRes.lineCount !== catalogExpectedAnimeCount) {
      integrityErrors.push(
        `Contagem divergente em catalog/${catalogDataFile}: manifesto=${catalogExpectedAnimeCount}, lido=${catalogJsonlRes.lineCount}.`,
      );
    }
    if (catalogJsonlRes.lineCount !== manifestAnimeRecords) {
      warnings.push(
        `Snapshots independentes de catálogo e episódios possuem contagens diferentes; temporadas e episódios fora do catálogo serão preservados: catálogo=${catalogJsonlRes.lineCount}, episódios=${manifestAnimeRecords}.`,
      );
    }

    // Cross-anime duplicate malId / anilistId diagnostics (warnings, do not drop valid Kitsu rows)
    const duplicateMalIdsAcrossAnimes = Array.from(malIdToAnimeIds.entries())
      .filter(([, ids]) => ids.length > 1)
      .map(([malId, animeIds]) => ({ malId, animeIds: animeIds.sort() }));
    const duplicateAnilistIdsAcrossAnimes = Array.from(anilistIdToAnimeIds.entries())
      .filter(([, ids]) => ids.length > 1)
      .map(([anilistId, animeIds]) => ({ anilistId, animeIds: animeIds.sort() }));
    if (duplicateMalIdsAcrossAnimes.length > 0) {
      warnings.push(`${duplicateMalIdsAcrossAnimes.length} malId(s) compartilhado(s) entre animes Kitsu distintos.`);
    }
    if (duplicateAnilistIdsAcrossAnimes.length > 0) {
      warnings.push(`${duplicateAnilistIdsAcrossAnimes.length} anilistId(s) compartilhado(s) entre animes Kitsu distintos.`);
    }

    // Validate alias & idAlias references to catalog_anime
    for (const alias of aliasesByKey.values()) {
      if (!animesById.has(alias.anime_id)) {
        integrityErrors.push(`Referência ausente em anime_alias: anime_id=${alias.anime_id} não existe no catálogo.`);
      }
    }
    for (const idAlias of idAliasesByOldId.values()) {
      if (!animesById.has(idAlias.current_id)) {
        integrityErrors.push(
          `Referência ausente em catalog_anime_id_alias: current_id=${idAlias.current_id} (old_id=${idAlias.old_id}).`,
        );
      }
    }

    // 4. Load & validate all 9 ENTITIES JSONLs
    const charactersById = new Map<string, EntityCharacterRecord>();
    const peopleById = new Map<string, EntityPersonRecord>();
    const rawStudiosById = new Map<string, EntityStudioRecord>();
    const rawCompaniesById = new Map<string, EntityCompanyRecord>();
    const animeCharactersByKey = new Map<string, EntityAnimeCharacterRelation>();
    const voiceActorsByKey = new Map<string, EntityCharacterVoiceActorRelation>();
    const animeStaffByKey = new Map<string, EntityAnimeStaffRelation>();
    const rawAnimeStudiosByKey = new Map<string, EntityAnimeStudioRelation>();
    const rawAnimeCompaniesByKey = new Map<string, EntityAnimeCompanyRelation>();

    const entitiesFilesReport = {} as Record<EntityFileName, { file: string; sha256: string; records: number }>;
    const entityFingerprints = new Map<string, string>();

    for (const fileName of ENTITY_FILE_NAMES) {
      const entry = entitiesFilesManifest[fileName];
      if (!entry || !isNonEmptyString(entry.file) || !isNonEmptyString(entry.sha256)) {
        throw new Error(`Entrada de manifesto ausente em entities.files.${fileName}.`);
      }
      const safeFile = safeManifestFileName(entry.file, `entities.files.${fileName}`);
      const expectedCount = Number(entitiesRecordsManifest[fileName] ?? -1);
      if (!Number.isSafeInteger(expectedCount) || expectedCount < 0) {
        throw new Error(`Contagem inválida em entities.records.${fileName}.`);
      }

      const verified = await streamAndVerifyJsonl<Record<string, unknown>>(
        join(entitiesResolved.dir, safeFile),
        entry.sha256,
        (rec, lineNumber) => {
          const checkDup = <T extends object>(map: Map<string, T>, key: string, value: T) => {
            const fpKey = `${fileName}::${key}`;
            const fp = stableJson(value);
            const prev = entityFingerprints.get(fpKey);
            if (prev !== undefined) {
              if (prev === fp) bumpDup(fileName);
              else integrityErrors.push(`Conflito de registro duplicado em ${fileName}: chave=${key} (linha ${lineNumber}).`);
              return;
            }
            entityFingerprints.set(fpKey, fp);
            map.set(key, value);
          };

          switch (fileName) {
            case "characters":
              if (!isNonEmptyString(rec.id) || !isNonEmptyString(rec.name)) {
                integrityErrors.push(`characters.jsonl:${lineNumber}: id/name inválido.`);
                return;
              }
              checkDup(charactersById, rec.id, rec as unknown as EntityCharacterRecord);
              break;
            case "people":
              if (!isNonEmptyString(rec.id) || !isNonEmptyString(rec.name)) {
                integrityErrors.push(`people.jsonl:${lineNumber}: id/name inválido.`);
                return;
              }
              checkDup(peopleById, rec.id, rec as unknown as EntityPersonRecord);
              break;
            case "studios":
              if (!isNonEmptyString(rec.id) || !isNonEmptyString(rec.name) || !isNullableInt(rec.establishedYear)) {
                integrityErrors.push(`studios.jsonl:${lineNumber}: registro de estúdio inválido.`);
                return;
              }
              checkDup(rawStudiosById, rec.id, rec as unknown as EntityStudioRecord);
              break;
            case "companies":
              if (!isNonEmptyString(rec.id) || !isNonEmptyString(rec.name)) {
                integrityErrors.push(`companies.jsonl:${lineNumber}: registro de empresa inválido.`);
                return;
              }
              checkDup(rawCompaniesById, rec.id, rec as unknown as EntityCompanyRecord);
              break;
            case "anime-characters":
              if (
                !isNonEmptyString(rec.animeId) ||
                !isNonEmptyString(rec.characterId) ||
                !["main", "supporting", "background"].includes(String(rec.role))
              ) {
                integrityErrors.push(`anime-characters.jsonl:${lineNumber}: relação inválida.`);
                return;
              }
              checkDup(
                animeCharactersByKey,
                `${rec.animeId}::${rec.characterId}`,
                rec as unknown as EntityAnimeCharacterRelation,
              );
              break;
            case "character-voice-actors":
              if (
                !isNonEmptyString(rec.animeId) ||
                !isNonEmptyString(rec.characterId) ||
                !isNonEmptyString(rec.personId) ||
                !isNonEmptyString(rec.language)
              ) {
                integrityErrors.push(`character-voice-actors.jsonl:${lineNumber}: relação inválida.`);
                return;
              }
              checkDup(
                voiceActorsByKey,
                `${rec.animeId}::${rec.characterId}::${rec.personId}::${rec.language}`,
                rec as unknown as EntityCharacterVoiceActorRelation,
              );
              break;
            case "anime-staff":
              if (!isNonEmptyString(rec.animeId) || !isNonEmptyString(rec.personId) || !isNonEmptyString(rec.role)) {
                integrityErrors.push(`anime-staff.jsonl:${lineNumber}: relação inválida.`);
                return;
              }
              checkDup(
                animeStaffByKey,
                `${rec.animeId}::${rec.personId}::${rec.role}`,
                rec as unknown as EntityAnimeStaffRelation,
              );
              break;
            case "anime-studios":
              if (!isNonEmptyString(rec.animeId) || !isNonEmptyString(rec.studioId) || !isBinaryFlag(rec.isMain)) {
                integrityErrors.push(`anime-studios.jsonl:${lineNumber}: relação inválida.`);
                return;
              }
              checkDup(
                rawAnimeStudiosByKey,
                `${rec.animeId}::${rec.studioId}`,
                rec as unknown as EntityAnimeStudioRelation,
              );
              break;
            case "anime-companies":
              if (
                !isNonEmptyString(rec.animeId) ||
                !isNonEmptyString(rec.companyId) ||
                !["producer", "licensor", "distributor"].includes(String(rec.role))
              ) {
                integrityErrors.push(`anime-companies.jsonl:${lineNumber}: relação inválida.`);
                return;
              }
              checkDup(
                rawAnimeCompaniesByKey,
                `${rec.animeId}::${rec.companyId}::${rec.role}`,
                rec as unknown as EntityAnimeCompanyRelation,
              );
              break;
          }
        },
        { label: `entities/${safeFile}` },
      );

      if (verified.lineCount !== expectedCount) {
        integrityErrors.push(
          `Contagem divergente em entities/${safeFile}: manifesto=${expectedCount}, lido=${verified.lineCount}.`,
        );
      }
      entitiesFilesReport[fileName] = { file: safeFile, sha256: verified.sha256, records: verified.lineCount };
    }

    // 5. Local deduplication of catalog_studio.name & catalog_company.name (UNIQUE constraint!)
    const studiosById = new Map<string, EntityStudioRecord>();
    const studioIdByNormName = new Map<string, string>();
    const studioIdRemap = new Map<string, string>();
    const studioMergeMap = new Map<string, StudioCompanyMergeEntry>();

    for (const studio of Array.from(rawStudiosById.values()).sort((a, b) => pickCanonicalId(a.id, b.id) === a.id ? -1 : 1)) {
      const normName = normalizeEntityName(studio.name);
      const existingCanonicalId = studioIdByNormName.get(normName);
      if (!existingCanonicalId) {
        studioIdByNormName.set(normName, studio.id);
        studioIdRemap.set(studio.id, studio.id);
        studiosById.set(studio.id, { ...studio });
      } else {
        studioIdRemap.set(studio.id, existingCanonicalId);
        const canonical = studiosById.get(existingCanonicalId)!;
        canonical.logoUrl = pickBestNullableString(canonical.logoUrl, studio.logoUrl);
        canonical.establishedYear = canonical.establishedYear ?? studio.establishedYear;
        canonical.description = pickBestNullableString(canonical.description, studio.description);
        const merge = studioMergeMap.get(normName) ?? {
          entity: "studio",
          normalizedName: normName,
          canonicalId: existingCanonicalId,
          mergedIds: [],
          originalNames: [canonical.name],
        };
        merge.mergedIds.push(studio.id);
        if (!merge.originalNames.includes(studio.name)) merge.originalNames.push(studio.name);
        studioMergeMap.set(normName, merge);
      }
    }

    const companiesById = new Map<string, EntityCompanyRecord>();
    const companyIdByNormName = new Map<string, string>();
    const companyIdRemap = new Map<string, string>();
    const companyMergeMap = new Map<string, StudioCompanyMergeEntry>();

    for (const company of Array.from(rawCompaniesById.values()).sort((a, b) => pickCanonicalId(a.id, b.id) === a.id ? -1 : 1)) {
      const normName = normalizeEntityName(company.name);
      const existingCanonicalId = companyIdByNormName.get(normName);
      if (!existingCanonicalId) {
        companyIdByNormName.set(normName, company.id);
        companyIdRemap.set(company.id, company.id);
        companiesById.set(company.id, { ...company });
      } else {
        companyIdRemap.set(company.id, existingCanonicalId);
        const canonical = companiesById.get(existingCanonicalId)!;
        canonical.logoUrl = pickBestNullableString(canonical.logoUrl, company.logoUrl);
        canonical.website = pickBestNullableString(canonical.website, company.website);
        const merge = companyMergeMap.get(normName) ?? {
          entity: "company",
          normalizedName: normName,
          canonicalId: existingCanonicalId,
          mergedIds: [],
          originalNames: [canonical.name],
        };
        merge.mergedIds.push(company.id);
        if (!merge.originalNames.includes(company.name)) merge.originalNames.push(company.name);
        companyMergeMap.set(normName, merge);
      }
    }

    // Remap anime_studio & anime_company locally
    const animeStudiosByKey = new Map<string, EntityAnimeStudioRelation>();
    let remappedAnimeStudioRows = 0;
    let dedupedAnimeStudioCollisions = 0;
    for (const rel of rawAnimeStudiosByKey.values()) {
      const canonicalStudioId = studioIdRemap.get(rel.studioId) ?? rel.studioId;
      if (canonicalStudioId !== rel.studioId) remappedAnimeStudioRows += 1;
      const key = `${rel.animeId}::${canonicalStudioId}`;
      const existing = animeStudiosByKey.get(key);
      if (existing) {
        existing.isMain = existing.isMain === 1 || rel.isMain === 1 ? 1 : 0;
        dedupedAnimeStudioCollisions += 1;
      } else {
        animeStudiosByKey.set(key, {
          animeId: rel.animeId,
          studioId: canonicalStudioId,
          isMain: rel.isMain,
        });
      }
    }

    const animeCompaniesByKey = new Map<string, EntityAnimeCompanyRelation>();
    let remappedAnimeCompanyRows = 0;
    let dedupedAnimeCompanyCollisions = 0;
    for (const rel of rawAnimeCompaniesByKey.values()) {
      const canonicalCompanyId = companyIdRemap.get(rel.companyId) ?? rel.companyId;
      if (canonicalCompanyId !== rel.companyId) remappedAnimeCompanyRows += 1;
      const key = `${rel.animeId}::${canonicalCompanyId}::${rel.role}`;
      if (animeCompaniesByKey.has(key)) {
        dedupedAnimeCompanyCollisions += 1;
      } else {
        animeCompaniesByKey.set(key, {
          animeId: rel.animeId,
          companyId: canonicalCompanyId,
          role: rel.role,
        });
      }
    }

    // Validate all entity foreign keys & anime references locally
    for (const rel of animeCharactersByKey.values()) {
      if (!animesById.has(rel.animeId)) {
        integrityErrors.push(`Referência ausente em anime_character: animeId=${rel.animeId}.`);
      }
      if (!charactersById.has(rel.characterId)) {
        integrityErrors.push(`Referência ausente em anime_character: characterId=${rel.characterId}.`);
      }
    }
    for (const rel of voiceActorsByKey.values()) {
      if (!animeCharactersByKey.has(`${rel.animeId}::${rel.characterId}`)) {
        integrityErrors.push(
          `Referência ausente em character_voice_actor: (${rel.animeId}, ${rel.characterId}) não existe em anime_character.`,
        );
      }
      if (!peopleById.has(rel.personId)) {
        integrityErrors.push(`Referência ausente em character_voice_actor: personId=${rel.personId}.`);
      }
    }
    for (const rel of animeStaffByKey.values()) {
      if (!animesById.has(rel.animeId)) {
        integrityErrors.push(`Referência ausente em anime_staff: animeId=${rel.animeId}.`);
      }
      if (!peopleById.has(rel.personId)) {
        integrityErrors.push(`Referência ausente em anime_staff: personId=${rel.personId}.`);
      }
    }
    for (const rel of animeStudiosByKey.values()) {
      if (!animesById.has(rel.animeId)) {
        integrityErrors.push(`Referência ausente em anime_studio: animeId=${rel.animeId}.`);
      }
      if (!studiosById.has(rel.studioId)) {
        integrityErrors.push(`Referência ausente em anime_studio: studioId=${rel.studioId}.`);
      }
    }
    for (const rel of animeCompaniesByKey.values()) {
      if (!animesById.has(rel.animeId)) {
        integrityErrors.push(`Referência ausente em anime_company: animeId=${rel.animeId}.`);
      }
      if (!companiesById.has(rel.companyId)) {
        integrityErrors.push(`Referência ausente em anime_company: companyId=${rel.companyId}.`);
      }
    }

    // 6. Load & validate EPISODES JSONLs (kitsu-episodes.jsonl is AUDIT ONLY!)
    const seasonsByKey = new Map<string, EpisodeSeasonRecord>();
    const seasonFpByKey = new Map<string, string>();
    const episodesById = new Map<string, EpisodeRecord>();
    const episodeFpById = new Map<string, string>();
    const episodeSlots = new Map<string, string>();
    const quarantinedEpisodeRecords: Array<{ id: string; animeId: string; seasonNumber: number; number: number; reason: string }> = [];
    const quarantinedSeasonRecords: Array<{ animeId: string; number: number; reason: string }> = [];
    const excludedAnimeCounts = new Map<string, { seasons: number; episodes: number }>();
    const excludedAnimeIds = new Set<string>(EPISODE_ANIME_IDS_EXCLUDED_FROM_STAGING);
    let rawAuditKitsuEpisodesCount = 0;
    let missingEpisodeAirdates = 0;
    let missingEpisodeSynopses = 0;
    let missingEpisodeTitles = 0;

    const episodesFilesReport = {} as Record<EpisodeFileName, { file: string; sha256: string; records: number }>;

    for (const fileName of EPISODE_FILE_NAMES) {
      const entry = episodesFilesManifest[fileName];
      if (!entry || !isNonEmptyString(entry.file) || !isNonEmptyString(entry.sha256)) {
        throw new Error(`Entrada de manifesto ausente em episodes.files.${fileName}.`);
      }
      const safeFile = safeManifestFileName(entry.file, `episodes.files.${fileName}`);
      const expectedCount = Number(episodesRecordsManifest[fileName] ?? -1);
      if (!Number.isSafeInteger(expectedCount) || expectedCount < 0) {
        throw new Error(`Contagem inválida em episodes.records.${fileName}.`);
      }

      const verified = await streamAndVerifyJsonl<Record<string, unknown>>(
        join(episodesResolved.dir, safeFile),
        entry.sha256,
        (rec, lineNumber) => {
          if (fileName === "seasons") {
            if (
              !isNonEmptyString(rec.animeId) ||
              !isPositiveSafeInt(rec.number) ||
              typeof rec.position !== "number" ||
              !Number.isSafeInteger(rec.position) ||
              rec.position < 0
            ) {
              integrityErrors.push(
                `Temporada anômala em seasons.jsonl:${lineNumber} (animeId=${String(rec.animeId)}, number=${String(rec.number)}).`,
              );
              return;
            }
            if (excludedAnimeIds.has(String(rec.animeId))) {
              const excluded = excludedAnimeCounts.get(String(rec.animeId)) ?? { seasons: 0, episodes: 0 };
              excluded.seasons += 1;
              excludedAnimeCounts.set(String(rec.animeId), excluded);
              return;
            }
            const key = `${rec.animeId}::${rec.number}`;
            const fp = stableJson(rec);
            const prev = seasonFpByKey.get(key);
            if (prev !== undefined) {
              if (prev === fp) bumpDup("catalog_season");
              else integrityErrors.push(`Conflito de temporada duplicada: ${key} (linha ${lineNumber}).`);
              return;
            }
            seasonFpByKey.set(key, fp);
            seasonsByKey.set(key, rec as unknown as EpisodeSeasonRecord);
          } else if (fileName === "episodes") {
            if (
              !isNonEmptyString(rec.id) ||
              !isNonEmptyString(rec.animeId) ||
              !isPositiveSafeInt(rec.seasonNumber) ||
              !isPositiveSafeInt(rec.number) ||
              !isBinaryFlag(rec.published)
            ) {
              integrityErrors.push(
                `Episódio anômalo em episodes.jsonl:${lineNumber} (id=${String(rec.id)}, animeId=${String(rec.animeId)}, s=${String(rec.seasonNumber)}, ep=${String(rec.number)}).`,
              );
              return;
            }
            if (excludedAnimeIds.has(String(rec.animeId))) {
              const excluded = excludedAnimeCounts.get(String(rec.animeId)) ?? { seasons: 0, episodes: 0 };
              excluded.episodes += 1;
              excludedAnimeCounts.set(String(rec.animeId), excluded);
              return;
            }
            const fp = stableJson(rec);
            const prev = episodeFpById.get(rec.id);
            if (prev !== undefined) {
              if (prev === fp) bumpDup("catalog_episode");
              else integrityErrors.push(`Conflito de episódio duplicado: id=${rec.id} (linha ${lineNumber}).`);
              return;
            }
            const slotKey = `${rec.animeId}::${rec.seasonNumber}::${rec.number}`;
            const prevSlotOwner = episodeSlots.get(slotKey);
            if (prevSlotOwner && prevSlotOwner !== rec.id) {
              warnings.push(
                `Episódio preservado no JSONL bruto, mas colocado em quarentena na projeção normalizada por conflito de slot (${slotKey}): ${prevSlotOwner} vs ${rec.id}.`,
              );
              quarantinedEpisodeRecords.push({
                id: String(rec.id), animeId: String(rec.animeId), seasonNumber: Number(rec.seasonNumber),
                number: Number(rec.number), reason: `slot-conflict-with:${prevSlotOwner}`,
              });
              return;
            }
            episodeSlots.set(slotKey, rec.id);
            episodeFpById.set(rec.id, fp);
            const ep = rec as unknown as EpisodeRecord;
            if (!ep.publishedAt) missingEpisodeAirdates += 1;
            if (!ep.synopsis) missingEpisodeSynopses += 1;
            if (!ep.title) missingEpisodeTitles += 1;
            episodesById.set(ep.id, ep);
          } else {
            // kitsu-episodes.jsonl: AUDIT ONLY — never imported into any database table!
            if (!isNonEmptyString(rec.animeId) || !isNonEmptyString(rec.kitsuEpisodeId) || !rec.resource) {
              integrityErrors.push(`Registro bruto inválido em kitsu-episodes.jsonl:${lineNumber}.`);
              return;
            }
            rawAuditKitsuEpisodesCount += 1;
          }
        },
        { label: `episodes/${safeFile}` },
      );

      if (verified.lineCount !== expectedCount) {
        integrityErrors.push(
          `Contagem divergente em episodes/${safeFile}: manifesto=${expectedCount}, lido=${verified.lineCount}.`,
        );
      }
      episodesFilesReport[fileName] = { file: safeFile, sha256: verified.sha256, records: verified.lineCount };
    }

    // Explicitly approved exclusions: these three anime are absent from the catalog
    // snapshot and must not enter episode staging or Public Read. Raw Kitsu audit
    // JSONL remains untouched and is still validated above.
    for (const [animeId, counts] of excludedAnimeCounts) {
      warnings.push(`Anime excluído da preparação de temporadas/episódios e Public Read por ausência no snapshot do catálogo: ${animeId} (${counts.seasons} temporadas, ${counts.episodes} episódios).`);
    }
    for (const season of seasonsByKey.values()) {
      if (!animesById.has(season.animeId)) {
        warnings.push(`Temporada preservada em hikari-episodes apesar de anime ausente no snapshot do catálogo: ${season.animeId}, S${season.number}.`);
      }
    }
    for (const ep of episodesById.values()) {
      if (!animesById.has(ep.animeId)) {
        warnings.push(`Episódio preservado em hikari-episodes apesar de anime ausente no snapshot do catálogo: ${ep.id} (${ep.animeId}).`);
      }
      if (!seasonsByKey.has(`${ep.animeId}::${ep.seasonNumber}`)) {
        warnings.push(`Episódio preservado apesar de temporada ausente no snapshot: ${ep.id} (${ep.animeId}, S${ep.seasonNumber}).`);
      }
    }

    // 7. Compute Public Read projections strictly offline (source_count=0, has_playable_source=0)
    const episodeStatsByAnime = new Map<
      string,
      { publishedCount: number; firstPublishedAt: string | null; latestPublishedAt: string | null }
    >();
    for (const ep of episodesById.values()) {
      if (ep.published !== 1) continue;
      const stats = episodeStatsByAnime.get(ep.animeId) ?? {
        publishedCount: 0,
        firstPublishedAt: null,
        latestPublishedAt: null,
      };
      stats.publishedCount += 1;
      if (ep.publishedAt) {
        if (!stats.firstPublishedAt || ep.publishedAt < stats.firstPublishedAt) {
          stats.firstPublishedAt = ep.publishedAt;
        }
        if (!stats.latestPublishedAt || ep.publishedAt > stats.latestPublishedAt) {
          stats.latestPublishedAt = ep.publishedAt;
        }
      }
      episodeStatsByAnime.set(ep.animeId, stats);
    }

    // 8. Build local temporary 4-DB SQLite staging & validate FTS5 + all 6 triggers
    const catalogDbPath = join(workDir, "staging-catalog.sqlite");
    const entitiesDbPath = join(workDir, "staging-entities.sqlite");
    const episodesDbPath = join(workDir, "staging-episodes.sqlite");
    const publicReadDbPath = join(workDir, "staging-public-read.sqlite");
    for (const p of [catalogDbPath, entitiesDbPath, episodesDbPath, publicReadDbPath]) {
      if (existsSync(p)) rmSync(p, { force: true });
    }

    catalogClient = createClient({ url: `file:${catalogDbPath}` });
    entitiesClient = createClient({ url: `file:${entitiesDbPath}` });
    episodesClient = createClient({ url: `file:${episodesDbPath}` });
    publicReadClient = createClient({ url: `file:${publicReadDbPath}` });

    await entitiesClient.execute(`PRAGMA foreign_keys = ON`);
    await catalogClient.execute(`PRAGMA foreign_keys = ON`);

    await initializeLocalFourDbSchemas({
      "hikari-catalog-principal": catalogClient,
      "hikari-entities": entitiesClient,
      "hikari-episodes": episodesClient,
      "hikari-public-read": publicReadClient,
    });

    // If there are integrity errors we still skip inserting broken rows so error reporting is exact
    let fts5Report: Fts5RebuildReport = {
      triggersBefore: [...TURSO_EXPECTED_SEARCH_TRIGGERS].sort(),
      triggersAfter: [...TURSO_EXPECTED_SEARCH_TRIGGERS].sort(),
      triggersExactMatch: true,
      integrityCheck: "skipped_due_to_integrity_errors",
      indexedRows: 0,
      expectedRows: animesById.size,
    };

    const sqliteIntegrityChecks: Record<FourDbLogicalName, string> = {
      "hikari-catalog-principal": "skipped",
      "hikari-entities": "skipped",
      "hikari-episodes": "skipped",
      "hikari-public-read": "skipped",
    };

    if (integrityErrors.length === 0) {
      // Load hikari-catalog-principal with triggers temporarily suspended + single-pass FTS5 rebuild
      fts5Report = await runWithCatalogTriggersSuspendedAndRebuildFts5(catalogClient, async () => {
        const animeStmts: InStatement[] = Array.from(animesById.values()).map((a) => ({
          sql: `INSERT INTO "catalog_anime" (
            "id", "title", "anilistId", "malId", "kitsuId",
            "titleRomaji", "titleEnglish", "titleNative",
            "cover", "banner", "synopsis",
            "format", "status", "episodesCount", "year", "season",
            "genres", "trailerId", "title_norm", "search_blob",
            "hidden", "show_in_recent", "score", "popularity", "trending",
            "country_of_origin", "createdAt", "updatedAt"
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
          args: [
            a.id, a.title, a.anilistId, a.malId, a.kitsuId,
            a.titleRomaji, a.titleEnglish, a.titleNative,
            a.cover, a.banner, a.synopsis,
            a.format, a.status, a.episodesCount, a.year, a.season,
            JSON.stringify(a.genres), a.trailerId, a.title_norm, a.search_blob,
            a.hidden, a.score, a.popularity, a.trending,
            a.country_of_origin, nowIso, nowIso,
          ],
        }));
        await execBatchInChunks(catalogClient!, animeStmts);

        const aliasStmts: InStatement[] = Array.from(aliasesByKey.values()).map((al) => ({
          sql: `INSERT INTO "anime_alias" ("anime_id", "alias", "alias_norm") VALUES (?, ?, ?)`,
          args: [al.anime_id, al.alias, al.alias_norm],
        }));
        await execBatchInChunks(catalogClient!, aliasStmts);

        const idAliasStmts: InStatement[] = Array.from(idAliasesByOldId.values()).map((ia) => ({
          sql: `INSERT INTO "catalog_anime_id_alias" (
            "old_id", "current_id", "anilist_id", "mal_id", "kitsu_id",
            "title_norm", "format", "year", "is_dubbed", "created_at", "updated_at"
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          args: [
            ia.old_id, ia.current_id, ia.anilist_id, ia.mal_id, ia.kitsu_id,
            ia.title_norm, ia.format, ia.year, ia.is_dubbed, nowIso, nowIso,
          ],
        }));
        await execBatchInChunks(catalogClient!, idAliasStmts);
      });

      // Load hikari-entities in strict FK-safe order
      await execBatchInChunks(
        entitiesClient,
        Array.from(charactersById.values()).map((c) => ({
          sql: `INSERT INTO "catalog_character" ("id", "name", "nativeName", "imageUrl", "description", "createdAt", "updatedAt")
                VALUES (?, ?, ?, ?, ?, ?, ?)`,
          args: [c.id, c.name, c.nativeName, c.imageUrl, c.description, nowIso, nowIso],
        })),
      );
      await execBatchInChunks(
        entitiesClient,
        Array.from(studiosById.values()).map((s) => ({
          sql: `INSERT INTO "catalog_studio" ("id", "name", "logoUrl", "establishedYear", "description", "createdAt", "updatedAt")
                VALUES (?, ?, ?, ?, ?, ?, ?)`,
          args: [s.id, s.name, s.logoUrl, s.establishedYear, s.description, nowIso, nowIso],
        })),
      );
      await execBatchInChunks(
        entitiesClient,
        Array.from(companiesById.values()).map((co) => ({
          sql: `INSERT INTO "catalog_company" ("id", "name", "logoUrl", "website", "createdAt", "updatedAt")
                VALUES (?, ?, ?, ?, ?, ?)`,
          args: [co.id, co.name, co.logoUrl, co.website, nowIso, nowIso],
        })),
      );
      await execBatchInChunks(
        entitiesClient,
        Array.from(peopleById.values()).map((p) => ({
          sql: `INSERT INTO "catalog_person" ("id", "name", "nativeName", "imageUrl", "biography", "createdAt", "updatedAt")
                VALUES (?, ?, ?, ?, ?, ?, ?)`,
          args: [p.id, p.name, p.nativeName, p.imageUrl, p.biography, nowIso, nowIso],
        })),
      );
      await execBatchInChunks(
        entitiesClient,
        Array.from(animeCharactersByKey.values()).map((r) => ({
          sql: `INSERT INTO "anime_character" ("animeId", "characterId", "role", "createdAt") VALUES (?, ?, ?, ?)`,
          args: [r.animeId, r.characterId, r.role, nowIso],
        })),
      );
      await execBatchInChunks(
        entitiesClient,
        Array.from(voiceActorsByKey.values()).map((r) => ({
          sql: `INSERT INTO "character_voice_actor" ("animeId", "characterId", "personId", "language", "createdAt")
                VALUES (?, ?, ?, ?, ?)`,
          args: [r.animeId, r.characterId, r.personId, r.language, nowIso],
        })),
      );
      await execBatchInChunks(
        entitiesClient,
        Array.from(animeStudiosByKey.values()).map((r) => ({
          sql: `INSERT INTO "anime_studio" ("animeId", "studioId", "isMain", "createdAt") VALUES (?, ?, ?, ?)`,
          args: [r.animeId, r.studioId, r.isMain, nowIso],
        })),
      );
      await execBatchInChunks(
        entitiesClient,
        Array.from(animeCompaniesByKey.values()).map((r) => ({
          sql: `INSERT INTO "anime_company" ("animeId", "companyId", "role", "createdAt") VALUES (?, ?, ?, ?)`,
          args: [r.animeId, r.companyId, r.role, nowIso],
        })),
      );
      await execBatchInChunks(
        entitiesClient,
        Array.from(animeStaffByKey.values()).map((r) => ({
          sql: `INSERT INTO "anime_staff" ("animeId", "personId", "role", "createdAt") VALUES (?, ?, ?, ?)`,
          args: [r.animeId, r.personId, r.role, nowIso],
        })),
      );

      // Load hikari-episodes (ONLY normalized seasons + episodes; raw kitsu-episodes.jsonl is NOT imported!)
      await execBatchInChunks(
        episodesClient,
        Array.from(seasonsByKey.values()).map((s) => ({
          sql: `INSERT INTO "catalog_season" ("animeId", "number", "title", "position", "createdAt")
                VALUES (?, ?, ?, ?, ?)`,
          args: [s.animeId, s.number, s.title, s.position, nowIso],
        })),
      );
      await execBatchInChunks(
        episodesClient,
        Array.from(episodesById.values()).map((ep) => ({
          sql: `INSERT INTO "catalog_episode" (
            "id", "animeId", "seasonNumber", "number", "title", "duration", "synopsis",
            "published", "publishedAt", "createdAt", "updatedAt"
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          args: [
            ep.id, ep.animeId, ep.seasonNumber, ep.number, ep.title, ep.duration, ep.synopsis,
            ep.published, ep.publishedAt, nowIso, nowIso,
          ],
        })),
      );

      // Load hikari-public-read (source_count = 0, has_playable_source = 0 strictly enforced!)
      await execBatchInChunks(
        publicReadClient,
        Array.from(animesById.values()).map((a) => {
          const stats = episodeStatsByAnime.get(a.id);
          return {
            sql: `INSERT INTO "public_anime_projection" (
              "anime_id", "title", "title_romaji", "title_english", "title_native",
              "cover", "banner", "synopsis", "format", "status", "episodes_count",
              "year", "season", "genres", "score", "popularity", "trending",
              "hidden", "archived_at", "country_of_origin", "duplicate_of_id",
              "published_episode_count", "first_episode_published_at", "latest_episode_published_at",
              "updated_at"
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?, ?, ?, ?)`,
            args: [
              a.id, a.title, a.titleRomaji, a.titleEnglish, a.titleNative,
              a.cover, a.banner, a.synopsis, a.format, a.status, a.episodesCount,
              a.year, a.season, JSON.stringify(a.genres), a.score, a.popularity, a.trending,
              a.hidden, a.country_of_origin,
              stats?.publishedCount ?? 0,
              stats?.firstPublishedAt ?? null,
              stats?.latestPublishedAt ?? null,
              nowIso,
            ],
          };
        }),
      );
      await execBatchInChunks(
        publicReadClient,
        Array.from(idAliasesByOldId.values()).map((ia) => ({
          sql: `INSERT INTO "public_anime_alias_projection" (
            "old_id", "current_id", "anilist_id", "mal_id", "kitsu_id",
            "title_norm", "format", "year", "is_dubbed"
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          args: [
            ia.old_id, ia.current_id, ia.anilist_id, ia.mal_id, ia.kitsu_id,
            ia.title_norm, ia.format, ia.year, ia.is_dubbed,
          ],
        })),
      );
      await execBatchInChunks(
        publicReadClient,
        Array.from(episodesById.values()).map((ep) => ({
          sql: `INSERT INTO "public_episode_projection" (
            "episode_id", "anime_id", "season_number", "episode_number", "title",
            "audio", "published", "published_at", "badge_lancamento", "badge_novo",
            "badge_final", "source_count", "has_playable_source", "updated_at"
          ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, 0, 0, 0, 0, 0, ?)`,
          args: [
            ep.id, ep.animeId, ep.seasonNumber, ep.number, ep.title,
            ep.published, ep.publishedAt, nowIso,
          ],
        })),
      );

      // Run PRAGMA integrity_check on all 4 staging DBs
      for (const [name, client] of [
        ["hikari-catalog-principal", catalogClient],
        ["hikari-entities", entitiesClient],
        ["hikari-episodes", episodesClient],
        ["hikari-public-read", publicReadClient],
      ] as const) {
        const check = await client.execute(`PRAGMA integrity_check`);
        sqliteIntegrityChecks[name] = String(check.rows[0]?.integrity_check ?? "unknown");
        if (sqliteIntegrityChecks[name] !== "ok") {
          integrityErrors.push(`PRAGMA integrity_check falhou em ${name}: ${sqliteIntegrityChecks[name]}`);
        }
      }
    }

    // 9. Counts & deterministic hashes
    const counts: OfflineValidationCounts = {
      catalog: {
        animes: animesById.size,
        aliases: aliasesByKey.size,
        idAliases: idAliasesByOldId.size,
        total: animesById.size + aliasesByKey.size + idAliasesByOldId.size,
      },
      entities: {
        characters: charactersById.size,
        people: peopleById.size,
        studios: studiosById.size,
        companies: companiesById.size,
        animeCharacters: animeCharactersByKey.size,
        characterVoiceActors: voiceActorsByKey.size,
        animeStaff: animeStaffByKey.size,
        animeStudios: animeStudiosByKey.size,
        animeCompanies: animeCompaniesByKey.size,
        total:
          charactersById.size +
          peopleById.size +
          studiosById.size +
          companiesById.size +
          animeCharactersByKey.size +
          voiceActorsByKey.size +
          animeStaffByKey.size +
          animeStudiosByKey.size +
          animeCompaniesByKey.size,
      },
      episodes: {
        seasons: seasonsByKey.size,
        episodes: episodesById.size,
        rawAuditKitsuEpisodes: rawAuditKitsuEpisodesCount,
        totalNormalized: seasonsByKey.size + episodesById.size,
      },
      publicRead: {
        publicAnimeProjection: animesById.size,
        publicAnimeAliasProjection: idAliasesByOldId.size,
        publicEpisodeProjection: episodesById.size,
        total: animesById.size + idAliasesByOldId.size + episodesById.size,
      },
    };

    const mismatches: string[] = [];
    const checkCount = (label: string, actual: number, expected: number) => {
      if (actual !== expected) mismatches.push(`${label}: obtido=${actual}, esperado=${expected}`);
    };
    checkCount("catalog.animes", counts.catalog.animes, EXPECTED_OFFLINE_VOLUMES.catalog.animes);
    checkCount("catalog.aliases", counts.catalog.aliases, EXPECTED_OFFLINE_VOLUMES.catalog.aliases);
    checkCount("catalog.idAliases", counts.catalog.idAliases, EXPECTED_OFFLINE_VOLUMES.catalog.idAliases);
    checkCount("entities.characters", counts.entities.characters, EXPECTED_OFFLINE_VOLUMES.entities.characters);
    checkCount("entities.people", counts.entities.people, EXPECTED_OFFLINE_VOLUMES.entities.people);
    checkCount("entities.studios", counts.entities.studios, EXPECTED_OFFLINE_VOLUMES.entities.studios);
    checkCount("entities.companies", counts.entities.companies, EXPECTED_OFFLINE_VOLUMES.entities.companies);
    checkCount("entities.animeCharacters", counts.entities.animeCharacters, EXPECTED_OFFLINE_VOLUMES.entities.animeCharacters);
    checkCount("entities.characterVoiceActors", counts.entities.characterVoiceActors, EXPECTED_OFFLINE_VOLUMES.entities.characterVoiceActors);
    checkCount("entities.animeStaff", counts.entities.animeStaff, EXPECTED_OFFLINE_VOLUMES.entities.animeStaff);
    checkCount("entities.animeStudios", counts.entities.animeStudios, EXPECTED_OFFLINE_VOLUMES.entities.animeStudios);
    checkCount("entities.animeCompanies", counts.entities.animeCompanies, EXPECTED_OFFLINE_VOLUMES.entities.animeCompanies);
    checkCount("episodes.seasons", counts.episodes.seasons, EXPECTED_OFFLINE_VOLUMES.episodes.seasons);
    checkCount("episodes.episodes", counts.episodes.episodes, EXPECTED_OFFLINE_VOLUMES.episodes.episodes);
    checkCount("episodes.rawAuditKitsuEpisodes", counts.episodes.rawAuditKitsuEpisodes, EXPECTED_OFFLINE_VOLUMES.episodes.rawAuditKitsuEpisodes);
    checkCount("publicRead.publicAnimeProjection", counts.publicRead.publicAnimeProjection, EXPECTED_OFFLINE_VOLUMES.publicRead.publicAnimeProjection);
    checkCount("publicRead.publicAnimeAliasProjection", counts.publicRead.publicAnimeAliasProjection, EXPECTED_OFFLINE_VOLUMES.publicRead.publicAnimeAliasProjection);
    checkCount("publicRead.publicEpisodeProjection", counts.publicRead.publicEpisodeProjection, EXPECTED_OFFLINE_VOLUMES.publicRead.publicEpisodeProjection);

    const normalizationExplainedMismatch = (mismatch: string): boolean => {
      if (/^entities\.studios:/.test(mismatch)) {
        return counts.entities.studios + studioMergeMap.size === EXPECTED_OFFLINE_VOLUMES.entities.studios;
      }
      if (/^entities\.companies:/.test(mismatch)) {
        return counts.entities.companies + companyMergeMap.size === EXPECTED_OFFLINE_VOLUMES.entities.companies;
      }
      if (/^entities\.animeCompanies:/.test(mismatch)) {
        return counts.entities.animeCompanies + dedupedAnimeCompanyCollisions === EXPECTED_OFFLINE_VOLUMES.entities.animeCompanies;
      }
      if (/^episodes\.episodes:|^publicRead\.publicEpisodeProjection:/.test(mismatch)) {
        return counts.episodes.episodes + quarantinedEpisodeRecords.length === EXPECTED_OFFLINE_VOLUMES.episodes.episodes;
      }
      return false;
    };
    const unexplainedMismatches = mismatches.filter((m) => !normalizationExplainedMismatch(m));
    if (strictExpectedCounts && unexplainedMismatches.length > 0) {
      integrityErrors.push(...unexplainedMismatches.map((m) => `Divergência de volume não explicada: ${m}`));
    }
    for (const mismatch of mismatches.filter(normalizationExplainedMismatch)) {
      warnings.push(`Diferença de contagem explicada pela normalização/quarentena: ${mismatch}`);
    }

    const hashKeys = <T>(keys: Iterable<string>, getter: (k: string) => T): string => {
      const hash = createHash("sha256");
      for (const k of Array.from(keys).sort()) {
        hash.update(stableJson(getter(k)));
        hash.update("\n");
      }
      return hash.digest("hex");
    };

    const datasetHashes: Record<string, string> = {
      catalog_anime: hashKeys(animesById.keys(), (k) => animesById.get(k)),
      anime_alias: hashKeys(aliasesByKey.keys(), (k) => aliasesByKey.get(k)),
      catalog_anime_id_alias: hashKeys(idAliasesByOldId.keys(), (k) => idAliasesByOldId.get(k)),
      catalog_character: hashKeys(charactersById.keys(), (k) => charactersById.get(k)),
      catalog_person: hashKeys(peopleById.keys(), (k) => peopleById.get(k)),
      catalog_studio: hashKeys(studiosById.keys(), (k) => studiosById.get(k)),
      catalog_company: hashKeys(companiesById.keys(), (k) => companiesById.get(k)),
      anime_character: hashKeys(animeCharactersByKey.keys(), (k) => animeCharactersByKey.get(k)),
      character_voice_actor: hashKeys(voiceActorsByKey.keys(), (k) => voiceActorsByKey.get(k)),
      anime_staff: hashKeys(animeStaffByKey.keys(), (k) => animeStaffByKey.get(k)),
      anime_studio: hashKeys(animeStudiosByKey.keys(), (k) => animeStudiosByKey.get(k)),
      anime_company: hashKeys(animeCompaniesByKey.keys(), (k) => animeCompaniesByKey.get(k)),
      catalog_season: hashKeys(seasonsByKey.keys(), (k) => seasonsByKey.get(k)),
      catalog_episode: hashKeys(episodesById.keys(), (k) => episodesById.get(k)),
    };

    const sourceFingerprintSha256 = sha256Text(
      stableJson({
        normalizationPolicyVersion: 2,
        excludedAnimeIdsFromEpisodeStaging: EPISODE_ANIME_IDS_EXCLUDED_FROM_STAGING,
        catalog: catalogJsonlRes.sha256,
        entities: entitiesFilesReport,
        episodes: episodesFilesReport,
      }),
    );

    return {
      version: 1,
      mode: "PREPARE",
      generatedAt: nowIso,
      zeroTursoAccessConfirmed: true,
      zeroExternalRequestsConfirmed: true,
      kitsuEpisodesRawAuditImported: false,
      targetDatabases: FOUR_DB_TARGET_NAMES,
      artifacts: {
        catalog: {
          inputPath: resolve(inputs.catalogPath),
          zipValidation: catalogResolved.zipValidation,
          manifestVersion: Number(catalogManifest.version),
          manifestGeneratedAt: String(catalogManifest.generatedAt ?? ""),
          sha256: catalogJsonlRes.sha256,
          animeRecords: catalogJsonlRes.lineCount,
        },
        entities: {
          inputPath: resolve(inputs.entitiesPath),
          zipValidation: entitiesResolved.zipValidation,
          manifestVersion: Number(entitiesManifest.version),
          manifestGeneratedAt: String(entitiesManifest.generatedAt ?? ""),
          files: entitiesFilesReport,
        },
        episodes: {
          inputPath: resolve(inputs.episodesPath),
          zipValidation: episodesResolved.zipValidation,
          manifestVersion: Number(episodesManifest.version),
          manifestGeneratedAt: String(episodesManifest.generatedAt ?? ""),
          files: episodesFilesReport,
          rawAuditNote: "kitsu-episodes.jsonl foi validado apenas para auditoria offline e NÃO foi importado para nenhuma tabela.",
        },
      },
      sourceFingerprintSha256,
      datasetHashes,
      counts,
      expectedCountsCheck: {
        strict: strictExpectedCounts,
        matchesExpected: mismatches.length === 0,
        mismatches,
      },
      deduplication: {
        identicalDuplicatesSkipped,
        studioNameMerges: Array.from(studioMergeMap.values()),
        companyNameMerges: Array.from(companyMergeMap.values()),
        remappedAnimeStudioRows,
        remappedAnimeCompanyRows,
        dedupedAnimeStudioCollisions,
        dedupedAnimeCompanyCollisions,
      },
      anomalies: {
        missingEpisodeAirdates,
        missingEpisodeSynopses,
        missingEpisodeTitles,
        quarantinedEpisodeRecords,
        quarantinedSeasonRecords,
        excludedAnimeFromEpisodeStaging: Array.from(excludedAnimeCounts, ([animeId, counts]) => ({ animeId, ...counts })).sort((a, b) => a.animeId.localeCompare(b.animeId)),
        duplicateMalIdsAcrossAnimes,
        duplicateAnilistIdsAcrossAnimes,
        warnings,
      },
      integrityErrors,
      staging: {
        workDir,
        keptOnDisk: keepStagingDbs,
        catalogDbPath: keepStagingDbs ? catalogDbPath : null,
        entitiesDbPath: keepStagingDbs ? entitiesDbPath : null,
        episodesDbPath: keepStagingDbs ? episodesDbPath : null,
        publicReadDbPath: keepStagingDbs ? publicReadDbPath : null,
        sqliteIntegrityChecks,
        fts5: {
          ...fts5Report,
          aliasTriggerRebuildsAvoided: aliasesByKey.size,
          prematureAnimeInsertBuildsAvoided: animesById.size,
        },
      },
      publicReadPolicy: {
        sourceCount: 0,
        hasPlayableSource: 0,
        derivedStrictlyFromOfflineStaging: true,
      },
      ok: integrityErrors.length === 0,
    };
  } finally {
    catalogClient?.close();
    entitiesClient?.close();
    episodesClient?.close();
    publicReadClient?.close();
    if (!keepStagingDbs && !inputs.workDir && existsSync(workDir)) {
      rmSync(workDir, { recursive: true, force: true });
    }
  }
}

// -----------------------------------------------------------------------------
// Mode 2: Planning Dry-Run & Operation Budget Estimator
// -----------------------------------------------------------------------------

export function buildOfflineDryRunPlan(
  prep: OfflinePreparationReport,
  options: {
    batchConfig?: Partial<BatchConfig>;
    budgetLimits?: Partial<OfflineBudgetLimits>;
    assumedExistingRowsPerTable?: Record<string, number>;
    maxSerializedRowBytesByTable?: Record<string, number>;
    exactInsertBatchCountsByTable?: Record<string, number>;
    now?: () => Date;
  } = {},
): OfflineDryRunPlan {
  const nowIso = (options.now ?? (() => new Date()))().toISOString();
  const batchConfig: BatchConfig = {
    ...DEFAULT_BATCH_CONFIG,
    ...options.batchConfig,
  };
  const budgetResolution = resolveOfflineBudgetLimits(options.budgetLimits);
  const budgetLimits = budgetResolution.limits;
  const assumed = options.assumedExistingRowsPerTable ?? {};
  const readExistingCount = (db: FourDbLogicalName, table: string, allowLegacyKey = true): number | null => {
    const qualifiedKey = `${db}.${table}`;
    const candidate = Object.prototype.hasOwnProperty.call(assumed, qualifiedKey)
      ? assumed[qualifiedKey]
      : allowLegacyKey
        ? assumed[table]
        : undefined;
    return Number.isSafeInteger(candidate) && Number(candidate) >= 0
      ? Number(candidate)
      : null;
  };
  const hasExistingCount = (db: FourDbLogicalName, table: string, allowLegacyKey = true) =>
    readExistingCount(db, table, allowLegacyKey) !== null;
  const existing = (db: FourDbLogicalName, table: string) =>
    readExistingCount(db, table) ?? 0;

  const tableRows: Array<{ db: FourDbLogicalName; table: string; insert: number }> = [
    { db: "hikari-catalog-principal", table: "catalog_anime", insert: prep.counts.catalog.animes },
    { db: "hikari-catalog-principal", table: "anime_alias", insert: prep.counts.catalog.aliases },
    { db: "hikari-catalog-principal", table: "catalog_anime_id_alias", insert: prep.counts.catalog.idAliases },
    { db: "hikari-entities", table: "catalog_character", insert: prep.counts.entities.characters },
    { db: "hikari-entities", table: "catalog_studio", insert: prep.counts.entities.studios },
    { db: "hikari-entities", table: "catalog_company", insert: prep.counts.entities.companies },
    { db: "hikari-entities", table: "catalog_person", insert: prep.counts.entities.people },
    { db: "hikari-entities", table: "anime_character", insert: prep.counts.entities.animeCharacters },
    { db: "hikari-entities", table: "character_voice_actor", insert: prep.counts.entities.characterVoiceActors },
    { db: "hikari-entities", table: "anime_studio", insert: prep.counts.entities.animeStudios },
    { db: "hikari-entities", table: "anime_company", insert: prep.counts.entities.animeCompanies },
    { db: "hikari-entities", table: "anime_staff", insert: prep.counts.entities.animeStaff },
    { db: "hikari-episodes", table: "episode_sources", insert: 0 },
    { db: "hikari-episodes", table: "catalog_season", insert: prep.counts.episodes.seasons },
    { db: "hikari-episodes", table: "catalog_episode", insert: prep.counts.episodes.episodes },
    { db: "hikari-public-read", table: "public_anime_projection", insert: prep.counts.publicRead.publicAnimeProjection },
    { db: "hikari-public-read", table: "public_anime_alias_projection", insert: prep.counts.publicRead.publicAnimeAliasProjection },
    { db: "hikari-public-read", table: "public_episode_projection", insert: prep.counts.publicRead.publicEpisodeProjection },
  ];

  const missingExistingRowCountTables = [
    ...tableRows
      .filter(({ db, table }) => !hasExistingCount(db, table))
      .map(({ db, table }) => `${db}.${table}`),
    ...BACKUP_ONLY_ROW_COUNT_REQUIREMENTS
      .filter(({ db, table }) => !hasExistingCount(db, table, false))
      .map(({ db, table }) => `${db}.${table}`),
  ];

  // Conservative batch size adjusted by params limit
  const effectiveStatementsPerBatch = Math.max(
    1,
    Math.min(batchConfig.batchSize, batchConfig.maxStatementsPerBatch),
  );
  const maxSerializedRowBytesByTable = options.maxSerializedRowBytesByTable ?? {};
  const missingPayloadEstimateTables = tableRows
    .filter(({ insert, table }) => insert > 0 && !Number.isSafeInteger(maxSerializedRowBytesByTable[table]))
    .map(({ db, table }) => `${db}.${table}`);
  const oversizedPayloadEstimateTables = tableRows
    .filter(({ insert, table }) => insert > 0 && Number.isSafeInteger(maxSerializedRowBytesByTable[table]) &&
      Number(maxSerializedRowBytesByTable[table]) + 1024 > batchConfig.maxPayloadBytesPerBatch)
    .map(({ db, table }) => `${db}.${table}`);

  const exactInsertBatchCountsByTable = options.exactInsertBatchCountsByTable;
  const missingExactBatchEstimateTables = tableRows
    .filter(({ insert, db, table }) => insert > 0 &&
      (!Number.isSafeInteger(exactInsertBatchCountsByTable?.[`${db}.${table}`]) ||
       Number(exactInsertBatchCountsByTable?.[`${db}.${table}`]) < 0))
    .map(({ db, table }) => `${db}.${table}`);

  const insertBatchesByTable: Record<string, number> = {};
  const tableEstimates: TableOperationEstimate[] = tableRows.map(({ db, table, insert }) => {
    const del = existing(db, table);
    const indexCount = INDEX_COUNT_BY_TABLE[table] ?? 0;
    const rowsRead = del; // existing rows scanned by the reset phase
    const baseWrites = del + insert;
    const indexAmp = baseWrites * indexCount;
    const maxRowBytes = Number(maxSerializedRowBytesByTable[table] ?? 0);
    // Fallback applies only to ad-hoc plans without persisted staging. The workflow
    // passes exact counts generated from the same SQL/args builder and runtime splitter.
    const payloadLimitedRows = maxRowBytes > 0
      ? Math.floor((batchConfig.maxPayloadBytesPerBatch - 1024) / (maxRowBytes + 1024))
      : effectiveStatementsPerBatch;
    const fallbackBatchSize = Math.max(1, Math.min(effectiveStatementsPerBatch, payloadLimitedRows));
    const exactBatchCount = exactInsertBatchCountsByTable?.[`${db}.${table}`];
    const insertBatches = insert === 0
      ? 0
      : Number.isSafeInteger(exactBatchCount) && Number(exactBatchCount) >= 0
        ? Number(exactBatchCount)
        : Math.ceil(insert / fallbackBatchSize);
    insertBatchesByTable[`${db}.${table}`] = insertBatches;
    return {
      db,
      table,
      rowsToDelete: del,
      rowsToInsert: insert,
      indexCount,
      estimatedRowsRead: rowsRead,
      estimatedRowsWritten: baseWrites,
      estimatedIndexWriteAmplification: indexAmp,
      // Reset is accounted once per database below, not as a delete batch per table.
      estimatedBatches: insertBatches,
    };
  });

  // FTS5 single-pass rebuild vs naive trigger-by-trigger
  const estimatedFts5SourceReads = prep.counts.catalog.animes + prep.counts.catalog.aliases;
  const estimatedFts5SourceWrites = prep.counts.catalog.animes; // 1 row per anime inserted once
  // Naive triggers: anime insert triggers (22,669 reads/writes) + alias insert triggers (each deletes + scans all aliases + inserts FTS5)
  const naiveTriggerReadsAvoided =
    prep.counts.catalog.animes + prep.counts.catalog.aliases * 3;
  const naiveTriggerWritesAvoided =
    prep.counts.catalog.animes + prep.counts.catalog.aliases * 2;

  const rowsToDelete = tableEstimates.reduce((acc, t) => acc + t.rowsToDelete, 0);
  const rowsToInsert = tableEstimates.reduce((acc, t) => acc + t.rowsToInsert, 0);
  const baseReads = tableEstimates.reduce((acc, t) => acc + t.estimatedRowsRead, 0);
  const baseWrites = tableEstimates.reduce((acc, t) => acc + t.estimatedRowsWritten, 0);
  const indexAmp = tableEstimates.reduce((acc, t) => acc + t.estimatedIndexWriteAmplification, 0);
  const resetTransactions = FOUR_DB_TARGET_NAMES.length;
  const fts5OverheadOperations = 12;
  const totalBatches = tableEstimates.reduce((acc, t) => acc + t.estimatedBatches, 0) + resetTransactions + fts5OverheadOperations;

  // The logical dump reads every content table plus preserved migration/sync/FTS rows.
  // Backup-only counts are supplied offline; none are queried from Turso here.
  const backupOnlyRowCounts = Object.fromEntries(
    BACKUP_ONLY_ROW_COUNT_REQUIREMENTS.map(({ db, table }) => [
      `${db}.${table}`,
      readExistingCount(db, table, false) ?? 0,
    ]),
  );
  const backupOnlyRowsByDb = new Map<FourDbLogicalName, number>();
  for (const requirement of BACKUP_ONLY_ROW_COUNT_REQUIREMENTS) {
    backupOnlyRowsByDb.set(
      requirement.db,
      (backupOnlyRowsByDb.get(requirement.db) ?? 0) +
        (backupOnlyRowCounts[`${requirement.db}.${requirement.table}`] ?? 0),
    );
  }

  const existingFtsRows =
    backupOnlyRowCounts["hikari-catalog-principal.catalog_anime_fts"] ?? 0;
  // The remote rebuild deletes the old virtual-table documents, inserts the new
  // documents, runs one FTS integrity check, then counts both FTS and anime rows.
  const estimatedFts5VerificationReads = prep.counts.catalog.animes * 3;
  const estimatedFts5Reads =
    estimatedFts5SourceReads + existingFtsRows + estimatedFts5VerificationReads;
  const estimatedFts5Writes = estimatedFts5SourceWrites + existingFtsRows;

  const estimatedLogicalBackupReads =
    rowsToDelete +
    Object.values(backupOnlyRowCounts).reduce((sum, count) => sum + count, 0);
  const estimatedRowsRead = baseReads + estimatedFts5Reads;
  const estimatedRowsWritten = baseWrites + estimatedFts5Writes;
  const estimatedRowsReadWithLogicalBackup = estimatedRowsRead + estimatedLogicalBackupReads;
  const estimatedRowsWrittenWithIndexReserve = estimatedRowsWritten + indexAmp;
  const estimatedTotalOpsWithoutBackup = estimatedRowsRead + estimatedRowsWritten + indexAmp;
  const estimatedTotalOpsWithLogicalBackup = estimatedTotalOpsWithoutBackup + estimatedLogicalBackupReads;

  const databaseEstimates = Object.fromEntries(
    FOUR_DB_TARGET_NAMES.map((db) => {
      const dbTables = tableEstimates.filter((estimate) => estimate.db === db);
      const dbRowsToDelete = dbTables.reduce((sum, estimate) => sum + estimate.rowsToDelete, 0);
      const dbRowsToInsert = dbTables.reduce((sum, estimate) => sum + estimate.rowsToInsert, 0);
      const dbReads =
        dbTables.reduce((sum, estimate) => sum + estimate.estimatedRowsRead, 0) +
        (db === "hikari-catalog-principal" ? estimatedFts5Reads : 0);
      const dbWrites =
        dbTables.reduce((sum, estimate) => sum + estimate.estimatedRowsWritten, 0) +
        (db === "hikari-catalog-principal" ? estimatedFts5Writes : 0);
      const dbIndexReserve = dbTables.reduce(
        (sum, estimate) => sum + estimate.estimatedIndexWriteAmplification,
        0,
      );
      const dbBackupReads = dbRowsToDelete + (backupOnlyRowsByDb.get(db) ?? 0);
      return [db, {
        rowsToDelete: dbRowsToDelete,
        rowsToInsert: dbRowsToInsert,
        estimatedRowsRead: dbReads,
        estimatedRowsWritten: dbWrites,
        estimatedIndexWriteAmplification: dbIndexReserve,
        estimatedLogicalBackupReads: dbBackupReads,
        estimatedRowsReadWithLogicalBackup: dbReads + dbBackupReads,
        estimatedRowsWrittenWithIndexReserve: dbWrites + dbIndexReserve,
        estimatedTotalOpsWithLogicalBackup:
          dbReads + dbWrites + dbIndexReserve + dbBackupReads,
      }];
    }),
  ) as Record<FourDbLogicalName, DatabaseOperationEstimate>;

  const risksAndBlockers: string[] = [];
  if (budgetResolution.violations.length > 0) {
    risksAndBlockers.push(
      `Limites solicitados acima do orçamento conservador Free compartilhado: ${budgetResolution.violations.join(" ")}`,
    );
  }
  risksAndBlockers.push(
    "Orçamento único compartilhado pelos quatro bancos: teto estimado de 7 milhões de escritas e 50 milhões de leituras, preservando margem da franquia Free.",
  );
  if (!prep.ok) {
    risksAndBlockers.push(`Preparação offline falhou com ${prep.integrityErrors.length} erro(s) de integridade.`);
  }
  if (missingExistingRowCountTables.length > 0) {
    risksAndBlockers.push(
      `Contagens existentes ausentes ou inválidas para ${missingExistingRowCountTables.length} tabela(s): ${missingExistingRowCountTables.join(", ")}. rowsToDelete permanece estimado como 0 nessas tabelas; o plano não pode aprovar execução real.`,
    );
  }
  if (missingPayloadEstimateTables.length > 0) {
    risksAndBlockers.push(`Estimativas de payload ausentes para ${missingPayloadEstimateTables.length} tabela(s): ${missingPayloadEstimateTables.join(", ")}.`);
  }
  if (oversizedPayloadEstimateTables.length > 0) {
    risksAndBlockers.push(`Há registro individual que excede o limite de payload em ${oversizedPayloadEstimateTables.join(", ")}.`);
  }
  if (missingExactBatchEstimateTables.length > 0) {
    risksAndBlockers.push(`Contagem exata de lotes de INSERT ausente para ${missingExactBatchEstimateTables.length} tabela(s); foi usado fallback conservador e o plano não pode aprovar execução real.`);
  }
  if (prep.anomalies.duplicateMalIdsAcrossAnimes.length > 0) {
    risksAndBlockers.push(
      `${prep.anomalies.duplicateMalIdsAcrossAnimes.length} malId(s) duplicados entre animes distintos exigem ciência antes de corte definitivo.`,
    );
  }
  if (prep.anomalies.duplicateAnilistIdsAcrossAnimes.length > 0) {
    risksAndBlockers.push(
      `${prep.anomalies.duplicateAnilistIdsAcrossAnimes.length} anilistId(s) duplicados entre animes distintos exigem ciência antes de corte definitivo.`,
    );
  }
  risksAndBlockers.push(
    "Os 4 bancos Turso não possuem atomicidade distribuída ACID; manter checkpoint persistente e backup verificado obrigatório antes de qualquer execução futura.",
  );
  risksAndBlockers.push(
    "Turso PITR não deve ser presumido habilitado até confirmação explícita no plano/console do Turso.",
  );
  risksAndBlockers.push(
    "Execução real permanece bloqueada por trava de segurança (REAL_EXECUTION_LOCKED_PENDING_AUDIT = true).",
  );

  let budgetExceeded = budgetResolution.violations.length > 0;
  if (estimatedRowsReadWithLogicalBackup > budgetLimits.maxRowsRead) {
    risksAndBlockers.push(`Orçamento excedido: estimatedRowsReadWithLogicalBackup=${estimatedRowsReadWithLogicalBackup} > maxRowsRead=${budgetLimits.maxRowsRead}.`);
    budgetExceeded = true;
  }
  if (estimatedRowsWrittenWithIndexReserve > budgetLimits.maxRowsWritten) {
    risksAndBlockers.push(
      `Orçamento excedido: estimatedRowsWritten+indexAmp=${estimatedRowsWrittenWithIndexReserve} > maxRowsWritten=${budgetLimits.maxRowsWritten}.`,
    );
    budgetExceeded = true;
  }
  if (estimatedTotalOpsWithLogicalBackup > budgetLimits.maxEstimatedOps) {
    risksAndBlockers.push(
      `Orçamento excedido: estimatedTotalOpsWithLogicalBackup=${estimatedTotalOpsWithLogicalBackup} > maxEstimatedOps=${budgetLimits.maxEstimatedOps}.`,
    );
    budgetExceeded = true;
  }
  if (totalBatches > budgetLimits.maxBatches) {
    risksAndBlockers.push(`Orçamento excedido: totalBatches=${totalBatches} > maxBatches=${budgetLimits.maxBatches}.`);
    budgetExceeded = true;
  }

  return {
    version: 1,
    mode: "DRY_RUN",
    generatedAt: nowIso,
    disclaimer: TURSO_BUDGET_DISCLAIMER,
    zeroTursoAccessConfirmed: true,
    zeroExternalRequestsConfirmed: true,
    sourceFingerprintSha256: prep.sourceFingerprintSha256,
    batchConfig: {
      ...batchConfig,
      batchSize: effectiveStatementsPerBatch,
    },
    budgetLimits,
    assumedExistingRowsPerTable: assumed,
    executionOrder: {
      "hikari-catalog-principal": {
        deleteOrder: FK_SAFE_DELETE_ORDER["hikari-catalog-principal"],
        insertOrder: FK_SAFE_INSERT_ORDER["hikari-catalog-principal"],
      },
      "hikari-entities": {
        deleteOrder: FK_SAFE_DELETE_ORDER["hikari-entities"],
        insertOrder: FK_SAFE_INSERT_ORDER["hikari-entities"],
      },
      "hikari-episodes": {
        deleteOrder: FK_SAFE_DELETE_ORDER["hikari-episodes"],
        insertOrder: FK_SAFE_INSERT_ORDER["hikari-episodes"],
      },
      "hikari-public-read": {
        deleteOrder: FK_SAFE_DELETE_ORDER["hikari-public-read"],
        insertOrder: FK_SAFE_INSERT_ORDER["hikari-public-read"],
      },
    },
    preservationRules: {
      preservedObjects: [
        "schemas",
        "tables",
        `indexes (catalog=${TURSO_CATALOG_PRIMARY_EXPECTED_INDEXES.length}, entities=${EXPECTED_ENTITIES_INDEXES.length}, episodes=${TURSO_EPISODES_EXPECTED_INDEXES.length}, public_read=${TURSO_PUBLIC_READ_EXPECTED_INDEXES.length})`,
        "triggers (6 FTS5)",
        "catalog_anime_fts",
      ],
      preservedControlTables: ["_turso_migrations", "turso_sync_state"],
      syncStateCleared: false,
      episodeSourcesAuthorizedToDeleteOnFullReplace: true,
    },
    tableEstimates,
    batchEstimate: {
      method: missingExactBatchEstimateTables.length === 0
        ? "exact_staging_statement_split"
        : "conservative_max_row_fallback",
      insertBatchesByTable,
      resetTransactions,
      fts5OverheadOperations,
    },
    databaseEstimates,
    fts5Plan: {
      strategy: "drop_6_triggers_bulk_load_single_rebuild_restore_verify",
      triggersPreserved: TURSO_EXPECTED_SEARCH_TRIGGERS,
      estimatedSinglePassReads: estimatedFts5Reads,
      estimatedSinglePassWrites: estimatedFts5Writes,
      existingFtsRowsDeleted: existingFtsRows,
      estimatedVerificationReads: estimatedFts5VerificationReads,
      naiveTriggerReadsAvoided,
      naiveTriggerWritesAvoided,
    },
    backupAudit: {
      currentLogicalDumpMethod: "src/lib/kitsu-import/backup-restore.server.ts#exportDatabaseLogicalDump",
      estimatedLogicalBackupReads,
      backupOnlyRowCounts,
      pitrEvaluation:
        "Turso PITR oferece recuperação sem leitura SQL em massa, mas depende do plano e janela de retenção ativos na organização; NÃO presumir habilitado sem verificação explícita. Dump lógico (exportDatabaseLogicalDump) consome SELECT * completo em todas as tabelas.",
      backupExecutedNow: false,
    },
    totals: {
      rowsToDelete,
      rowsToInsert,
      estimatedRowsRead,
      estimatedRowsReadWithLogicalBackup,
      estimatedRowsWritten,
      estimatedRowsWrittenWithIndexReserve,
      estimatedIndexWriteAmplification: indexAmp,
      estimatedFts5Reads,
      estimatedFts5Writes,
      estimatedLogicalBackupReads,
      estimatedTotalOpsWithoutBackup,
      estimatedTotalOpsWithLogicalBackup,
      estimatedTotalBatches: totalBatches,
    },
    risksAndBlockers,
    missingExistingRowCountTables,
    maxSerializedRowBytesByTable,
    missingPayloadEstimateTables,
    oversizedPayloadEstimateTables,
    missingExactBatchEstimateTables,
    executionApprovalEligible: prep.ok && !budgetExceeded && missingExistingRowCountTables.length === 0 && missingPayloadEstimateTables.length === 0 && oversizedPayloadEstimateTables.length === 0 && missingExactBatchEstimateTables.length === 0,
    budgetExceeded,
    // A dry-run can be generated successfully without live row counts, but it is not execution-eligible.
    ok: prep.ok && !budgetExceeded,
  };
}

// -----------------------------------------------------------------------------
// Checkpoint, Error Classification, Retry with Exponential Backoff + Jitter,
// Circuit Breaker & Chunked Batch Executor (tested locally — never hits Turso)
// -----------------------------------------------------------------------------

export function createCheckpoint(sourceFingerprintSha256: string, runId: string = randomUUID(), now = new Date()): OfflineImportCheckpoint {
  const ts = now.toISOString();
  return {
    version: 3,
    runId,
    sourceFingerprintSha256,
    batchPlanSha256: null,
    completedTablePlanSha256: {},
    targetDb: null,
    currentTable: null,
    lastConfirmedBatch: -1,
    confirmedRowsByTable: {},
    completedTables: [],
    failedBatches: [],
    pendingBatch: null,
    state: "initialized",
    totalBatchesExecuted: 0,
    totalRowsWritten: 0,
    totalRetriesUsed: 0,
    consecutiveFailures: 0,
    startedAt: ts,
    updatedAt: ts,
  };
}

export function saveCheckpointAtomic(checkpointPath: string, checkpoint: OfflineImportCheckpoint): void {
  const absPath = resolve(checkpointPath);
  mkdirSync(dirname(absPath), { recursive: true });
  const tempPath = `${absPath}.tmp`;
  writeFileSync(tempPath, `${JSON.stringify(checkpoint, null, 2)}\n`, "utf8");
  renameSync(tempPath, absPath);
}

export interface OfflineStagingDatabaseArtifact {
  file: string;
  sizeBytes: number;
  sha256: string;
  integrityCheck: "ok";
}

export interface OfflineStagingManifest {
  version: 1;
  generatedAt: string;
  sourceFingerprintSha256: string;
  stagingDirectory: string;
  checkpoint: {
    file: string;
    runId: string;
    sha256: string;
  };
  databases: Record<FourDbLogicalName, OfflineStagingDatabaseArtifact>;
  counts: OfflineValidationCounts;
  fts5: {
    integrityCheck: string;
    indexedRows: number;
    expectedRows: number;
    triggersExactMatch: boolean;
  };
}

async function sha256File(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}

/**
 * Persists a verifiable manifest for the four local SQLite staging databases.
 * It never opens a Turso URL or executes remote SQL.
 */
export async function writeOfflineStagingManifest(
  prep: OfflinePreparationReport,
  manifestPath: string,
  checkpointPath: string,
  now: () => Date = () => new Date(),
): Promise<OfflineStagingManifest> {
  if (!prep.ok) {
    throw new Error("Staging não pode ser publicado: a preparação offline contém erros de integridade.");
  }
  if (!prep.staging.keptOnDisk) {
    throw new Error("Staging não foi preservado. Execute a preparação com --keep-staging e --work-dir.");
  }
  if (prep.staging.fts5.integrityCheck !== "ok" || prep.staging.fts5.triggersExactMatch !== true) {
    throw new Error("Staging não pode ser publicado: integridade FTS5 ou restauração dos triggers não foi confirmada.");
  }

  const checkpoint = loadAndValidateCheckpoint(checkpointPath, prep.sourceFingerprintSha256);
  if (!checkpoint) {
    throw new Error("Checkpoint persistente não encontrado.");
  }

  const workDir = resolve(prep.staging.workDir);
  const candidates: Array<{ db: FourDbLogicalName; path: string | null }> = [
    { db: "hikari-catalog-principal", path: prep.staging.catalogDbPath },
    { db: "hikari-entities", path: prep.staging.entitiesDbPath },
    { db: "hikari-episodes", path: prep.staging.episodesDbPath },
    { db: "hikari-public-read", path: prep.staging.publicReadDbPath },
  ];

  const databases = {} as Record<FourDbLogicalName, OfflineStagingDatabaseArtifact>;
  for (const { db, path } of candidates) {
    if (!isNonEmptyString(path)) {
      throw new Error(`Caminho do staging ausente para ${db}.`);
    }
    const absolutePath = resolve(path);
    if (absolutePath !== workDir && !absolutePath.startsWith(`${workDir}${sep}`)) {
      throw new Error(`Arquivo de staging fora do workDir permitido para ${db}.`);
    }
    if (!existsSync(absolutePath) || !statSync(absolutePath).isFile()) {
      throw new Error(`Arquivo SQLite de staging ausente ou inválido para ${db}: ${absolutePath}`);
    }
    if (prep.staging.sqliteIntegrityChecks[db] !== "ok") {
      throw new Error(`PRAGMA integrity_check não aprovado para ${db}.`);
    }
    const stat = statSync(absolutePath);
    databases[db] = {
      file: absolutePath.slice(workDir.length + (absolutePath.startsWith(workDir + sep) ? 1 : 0)),
      sizeBytes: stat.size,
      sha256: await sha256File(absolutePath),
      integrityCheck: "ok",
    };
  }

  const absoluteCheckpointPath = resolve(checkpointPath);
  if (!existsSync(absoluteCheckpointPath) || !statSync(absoluteCheckpointPath).isFile()) {
    throw new Error("Arquivo de checkpoint não existe ou não é regular.");
  }
  const absoluteManifestPath = resolve(manifestPath);
  const manifestDirectory = dirname(absoluteManifestPath);
  const stagingDirectory = relative(manifestDirectory, workDir);
  if (!stagingDirectory || resolve(manifestDirectory, stagingDirectory) !== workDir) {
    throw new Error("Diretório do staging não pôde ser representado como caminho relativo ao manifesto.");
  }

  const manifest: OfflineStagingManifest = {
    version: 1,
    generatedAt: now().toISOString(),
    sourceFingerprintSha256: prep.sourceFingerprintSha256,
    stagingDirectory,
    checkpoint: {
      file: absoluteCheckpointPath.split(/[\\/]/).pop() ?? "checkpoint.json",
      runId: checkpoint.runId,
      sha256: await sha256File(absoluteCheckpointPath),
    },
    databases,
    counts: prep.counts,
    fts5: {
      integrityCheck: prep.staging.fts5.integrityCheck,
      indexedRows: prep.staging.fts5.indexedRows,
      expectedRows: prep.staging.fts5.expectedRows,
      triggersExactMatch: prep.staging.fts5.triggersExactMatch,
    },
  };

  mkdirSync(dirname(absoluteManifestPath), { recursive: true });
  const temporaryPath = `${absoluteManifestPath}.tmp-${process.pid}`;
  writeFileSync(temporaryPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  renameSync(temporaryPath, absoluteManifestPath);
  return manifest;
}

export function loadAndValidateCheckpoint(
  checkpointPath: string,
  expectedSourceFingerprintSha256: string,
): OfflineImportCheckpoint | null {
  const absPath = resolve(checkpointPath);
  if (!existsSync(absPath)) return null;
  const parsed = JSON.parse(readFileSync(absPath, "utf8")) as OfflineImportCheckpoint;
  if (parsed.version !== 3) {
    throw new Error(`Versão de checkpoint não suportada: ${String(parsed.version)}`);
  }
  if (parsed.sourceFingerprintSha256 !== expectedSourceFingerprintSha256) {
    throw new Error(
      `Checkpoint incompatível: hashes de origem mudaram (checkpoint=${parsed.sourceFingerprintSha256}, atual=${expectedSourceFingerprintSha256}).`,
    );
  }
  if (parsed.pendingBatch != null) {
    const pending = parsed.pendingBatch;
    if (!FOUR_DB_TARGET_NAMES.includes(pending.db) ||
        !isNonEmptyString(pending.table) ||
        !Number.isSafeInteger(pending.batchIndex) || pending.batchIndex < 0 ||
        !/^[a-f0-9]{64}$/i.test(pending.batchId) ||
        !/^[a-f0-9]{64}$/i.test(pending.batchPlanSha256) ||
        !Number.isSafeInteger(pending.rowCount) || pending.rowCount < 1 ||
        !isNonEmptyString(pending.preparedAt)) {
      throw new Error("Checkpoint inválido: marcador de lote pendente está malformado.");
    }
  }
  return parsed;
}

export function classifyExecutionError(error: unknown): ErrorClassification {
  const msg = (error instanceof Error ? error.message : String(error)).toLowerCase();
  const permanentPatterns = [
    "sqlite_constraint",
    "unique constraint",
    "foreign key constraint",
    "syntax error",
    "no such table",
    "no such column",
    "check constraint",
    "401",
    "403",
    "unauthorized",
    "forbidden",
    "invalid auth token",
    "budget exceeded",
    "orçamento excedido",
    "authorization",
    "permanent",
  ];
  if (permanentPatterns.some((p) => msg.includes(p))) return "permanent";

  const safeToRetryPatterns = [
    "429",
    "too many requests",
    "rate limit",
    "sqlite_busy",
    "database is locked",
    "econnrefused",
    "eai_again",
    "enotfound",
  ];
  if (safeToRetryPatterns.some((p) => msg.includes(p))) return "transient";

  // A timeout, reset, fetch failure or 5xx may happen AFTER the server committed
  // the write. Retrying blindly could duplicate or corrupt a batch.
  const ambiguousOutcomePatterns = [
    "500",
    "502",
    "503",
    "504",
    "etimedout",
    "econnreset",
    "timeout",
    "timed out",
    "network",
    "fetch failed",
  ];
  if (ambiguousOutcomePatterns.some((p) => msg.includes(p))) return "ambiguous";

  // Fail closed: unknown errors are treated as permanent to prevent aggressive retries.
  return "permanent";
}

export function splitStatementsIntoConservativeBatches(
  statements: InStatement[],
  config: BatchConfig = DEFAULT_BATCH_CONFIG,
): InStatement[][] {
  const batches: InStatement[][] = [];
  let current: InStatement[] = [];
  let currentParams = 0;
  let currentBytes = 0;

  for (const stmt of statements) {
    const stmtSql = typeof stmt === "string" ? stmt : stmt.sql;
    const stmtArgs = typeof stmt === "string" ? [] : Array.isArray(stmt.args) ? stmt.args : [];
    const stmtParams = stmtArgs.length;
    const stmtBytes = Buffer.byteLength(stmtSql, "utf8") + Buffer.byteLength(JSON.stringify(stmtArgs), "utf8");

    if (stmtBytes > config.maxPayloadBytesPerBatch) {
      throw new Error(`Instrução única excede maxPayloadBytesPerBatch (${stmtBytes} > ${config.maxPayloadBytesPerBatch}).`);
    }

    const wouldExceed =
      current.length > 0 &&
      (current.length >= config.batchSize ||
        current.length >= config.maxStatementsPerBatch ||
        currentParams + stmtParams > config.maxParamsPerBatch ||
        currentBytes + stmtBytes > config.maxPayloadBytesPerBatch);

    if (wouldExceed) {
      batches.push(current);
      current = [];
      currentParams = 0;
      currentBytes = 0;
    }

    current.push(stmt);
    currentParams += stmtParams;
    currentBytes += stmtBytes;
  }

  if (current.length > 0) batches.push(current);
  return batches;
}

export interface OfflineStagingInsertStatements {
  columns: string[];
  statements: InStatement[];
}

/**
 * Builds INSERT statements using the same SQLite metadata, column ordering,
 * SQL text and bound-value conversion used by the remote importer.
 */
export async function buildOfflineStagingInsertStatements(
  source: Client,
  db: FourDbLogicalName,
  table: string,
): Promise<OfflineStagingInsertStatements> {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(table)) {
    throw new Error(`Tabela staging inválida: ${db}.${table}`);
  }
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
  return { columns, statements };
}

export interface OfflineStagingBatchEstimate {
  insertBatchesByTable: Record<string, number>;
  insertRowsByTable: Record<string, number>;
  paramsPerStatementByTable: Record<string, number>;
  totalInsertBatches: number;
}

/**
 * Counts local staging INSERT batches with the exact shared statement builder
 * and the same splitter called by runTableBatchesWithCheckpoint.
 * This function opens only the four local SQLite files and runs read queries.
 */
export async function estimateOfflineStagingBatchCounts(
  prep: OfflinePreparationReport,
  batchConfig: BatchConfig = DEFAULT_BATCH_CONFIG,
): Promise<OfflineStagingBatchEstimate> {
  if (!prep.ok || !prep.staging.keptOnDisk) {
    throw new Error("Estimativa exata exige preparação válida e os quatro SQLite de staging preservados.");
  }

  const databasePathFields: Record<FourDbLogicalName, keyof OfflinePreparationReport["staging"]> = {
    "hikari-catalog-principal": "catalogDbPath",
    "hikari-entities": "entitiesDbPath",
    "hikari-episodes": "episodesDbPath",
    "hikari-public-read": "publicReadDbPath",
  };
  const expectedRowsByTable: Record<string, number> = {
    "hikari-catalog-principal.catalog_anime": prep.counts.catalog.animes,
    "hikari-catalog-principal.anime_alias": prep.counts.catalog.aliases,
    "hikari-catalog-principal.catalog_anime_id_alias": prep.counts.catalog.idAliases,
    "hikari-entities.catalog_character": prep.counts.entities.characters,
    "hikari-entities.catalog_studio": prep.counts.entities.studios,
    "hikari-entities.catalog_company": prep.counts.entities.companies,
    "hikari-entities.catalog_person": prep.counts.entities.people,
    "hikari-entities.anime_character": prep.counts.entities.animeCharacters,
    "hikari-entities.character_voice_actor": prep.counts.entities.characterVoiceActors,
    "hikari-entities.anime_studio": prep.counts.entities.animeStudios,
    "hikari-entities.anime_company": prep.counts.entities.animeCompanies,
    "hikari-entities.anime_staff": prep.counts.entities.animeStaff,
    "hikari-episodes.catalog_season": prep.counts.episodes.seasons,
    "hikari-episodes.catalog_episode": prep.counts.episodes.episodes,
    "hikari-public-read.public_anime_projection": prep.counts.publicRead.publicAnimeProjection,
    "hikari-public-read.public_anime_alias_projection": prep.counts.publicRead.publicAnimeAliasProjection,
    "hikari-public-read.public_episode_projection": prep.counts.publicRead.publicEpisodeProjection,
  };

  const workDir = resolve(prep.staging.workDir);
  const clients = {} as Partial<Record<FourDbLogicalName, Client>>;
  const estimate: OfflineStagingBatchEstimate = {
    insertBatchesByTable: {},
    insertRowsByTable: {},
    paramsPerStatementByTable: {},
    totalInsertBatches: 0,
  };

  try {
    for (const db of FOUR_DB_TARGET_NAMES) {
      const field = databasePathFields[db];
      const stagingPath = prep.staging[field];
      if (typeof stagingPath !== "string" || !stagingPath.trim()) {
        throw new Error(`Arquivo SQLite local ausente para ${db}.`);
      }
      const absolutePath = resolve(stagingPath);
      if (absolutePath !== workDir && !absolutePath.startsWith(`${workDir}${sep}`)) {
        throw new Error(`Arquivo de staging fora do workDir permitido para ${db}.`);
      }
      if (!existsSync(absolutePath) || !statSync(absolutePath).isFile()) {
        throw new Error(`Arquivo SQLite de staging ausente ou inválido para ${db}: ${absolutePath}`);
      }
      if (prep.staging.sqliteIntegrityChecks[db] !== "ok") {
        throw new Error(`PRAGMA integrity_check não aprovado para ${db}.`);
      }

      const client = createClient({ url: `file:${absolutePath}` });
      clients[db] = client;
      const integrity = await client.execute("PRAGMA integrity_check");
      if (String(integrity.rows[0]?.integrity_check ?? "") !== "ok") {
        throw new Error(`SQLite staging corrompido durante a estimativa: ${db}.`);
      }

      for (const table of FK_SAFE_INSERT_ORDER[db]) {
        const key = `${db}.${table}`;
        const expectedRows = expectedRowsByTable[key];
        if (!Number.isSafeInteger(expectedRows) || expectedRows < 0) {
          throw new Error(`Contagem de staging esperada ausente para ${key}.`);
        }
        const { columns, statements } = await buildOfflineStagingInsertStatements(client, db, table);
        if (statements.length !== expectedRows) {
          throw new Error(`Contagem divergente em ${key}: staging=${statements.length}, preparação=${expectedRows}.`);
        }
        const batches = splitStatementsIntoConservativeBatches(statements, batchConfig);
        estimate.insertBatchesByTable[key] = batches.length;
        estimate.insertRowsByTable[key] = statements.length;
        estimate.paramsPerStatementByTable[key] = columns.length;
        estimate.totalInsertBatches += batches.length;
      }
    }
  } finally {
    await Promise.all(Object.values(clients).filter((client): client is Client => Boolean(client)).map((client) => client.close()));
  }

  if (Object.keys(estimate.insertBatchesByTable).length !== Object.keys(expectedRowsByTable).length) {
    throw new Error("Estimativa de lotes incompleta: nem todas as tabelas de inserção dos quatro bancos foram verificadas.");
  }
  return estimate;
}

export type BatchReconciliationResult = "committed" | "not_committed" | "unknown";

export interface PendingBatchReconciliation {
  db: FourDbLogicalName;
  table: string;
  batchIndex: number;
  batchId: string;
  batchPlanSha256: string;
  rowCount: number;
  preparedAt: string;
}

export interface ResilientBatchExecutorOptions {
  db: FourDbLogicalName;
  table: string;
  statements: InStatement[];
  batchConfig?: BatchConfig;
  budgetLimits?: OfflineBudgetLimits;
  checkpoint: OfflineImportCheckpoint;
  checkpointPath: string;
  /**
   * Must verify the complete batch against the remote destination.
   * "committed" means every statement's intended effect is present;
   * "not_committed" means none of the batch was applied;
   * "unknown" must fail closed. Never infer from a partial row count.
   */
  reconcileBatch: (
    batch: InStatement[],
    pending: PendingBatchReconciliation,
  ) => Promise<BatchReconciliationResult>;
  /**
   * Must submit the batch atomically at the destination. If the server cannot
   * guarantee all-or-nothing behavior, reconciliation must return "unknown".
   */
  executeBatch: (batch: InStatement[], batchIndex: number) => Promise<void>;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  maxConsecutiveFailures?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  now?: () => Date;
}

function createDeterministicBatchId(
  batchPlanSha256: string,
  batchIndex: number,
  batch: InStatement[],
): string {
  const hash = createHash("sha256");
  hash.update(stableJson({ batchPlanSha256, batchIndex, batch }));
  return hash.digest("hex");
}

function confirmBatchInCheckpoint(
  checkpoint: OfflineImportCheckpoint,
  tableKey: string,
  batchIndex: number,
  batch: InStatement[],
  now: () => Date,
): void {
  checkpoint.lastConfirmedBatch = batchIndex;
  checkpoint.totalBatchesExecuted += 1;
  checkpoint.totalRowsWritten += batch.length;
  checkpoint.confirmedRowsByTable[tableKey] = (checkpoint.confirmedRowsByTable[tableKey] ?? 0) + batch.length;
  checkpoint.pendingBatch = null;
  checkpoint.consecutiveFailures = 0;
  checkpoint.state = "running";
  checkpoint.updatedAt = now().toISOString();
}

export async function runTableBatchesWithCheckpoint(
  options: ResilientBatchExecutorOptions,
): Promise<{ executedBatches: number; skippedBatches: number; retriesUsed: number; rowsWritten: number }> {
  const batchConfig = options.batchConfig ?? DEFAULT_BATCH_CONFIG;
  const budgetResolution = resolveOfflineBudgetLimits(options.budgetLimits);
  if (budgetResolution.violations.length > 0) {
    throw new Error(
      `Budget configuration rejected by Free-tier safety caps: ${budgetResolution.violations.join(" ")}`,
    );
  }
  const budgetLimits = budgetResolution.limits;
  const baseBackoffMs = options.baseBackoffMs ?? 200;
  const maxBackoffMs = options.maxBackoffMs ?? 5_000;
  const maxConsecutiveFailures = options.maxConsecutiveFailures ?? 3;
  const sleep = options.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const random = options.random ?? Math.random;
  const now = options.now ?? (() => new Date());

  const cp = options.checkpoint;
  const tableKey = `${options.db}:${options.table}`;
  const batches = splitStatementsIntoConservativeBatches(options.statements, batchConfig);
  const batchPlanHash = createHash("sha256");
  batchPlanHash.update(stableJson({
    sourceFingerprintSha256: cp.sourceFingerprintSha256,
    db: options.db,
    table: options.table,
    batchConfig,
    statementCount: options.statements.length,
    batchCount: batches.length,
  }));
  for (const statement of options.statements) {
    batchPlanHash.update(stableJson(statement));
    batchPlanHash.update("\n");
  }
  const batchPlanSha256 = batchPlanHash.digest("hex");

  if (cp.completedTables.includes(tableKey)) {
    if (cp.pendingBatch?.db === options.db && cp.pendingBatch.table === options.table) {
      throw new Error(`Checkpoint inválido: tabela ${tableKey} consta como concluída, mas ainda possui lote pendente.`);
    }
    if (cp.completedTablePlanSha256[tableKey] !== batchPlanSha256) {
      throw new Error(`Checkpoint incompatível: o plano da tabela concluída ${tableKey} mudou.`);
    }
    return { executedBatches: 0, skippedBatches: 0, retriesUsed: 0, rowsWritten: 0 };
  }

  const resumingCurrentTable = cp.targetDb === options.db && cp.currentTable === options.table;
  if (resumingCurrentTable && cp.batchPlanSha256 !== batchPlanSha256) {
    throw new Error(`Checkpoint incompatível: configuração ou conteúdo dos lotes mudou para ${tableKey}; não é seguro retomar.`);
  }
  let resumeFromBatch = resumingCurrentTable ? cp.lastConfirmedBatch + 1 : 0;

  // Reconcile a write-ahead marker before considering any replay. This covers
  // process death after the server committed but before the local checkpoint advanced.
  const pending = cp.pendingBatch ?? null;
  if (pending) {
    if (!resumingCurrentTable || pending.db !== options.db || pending.table !== options.table ||
        pending.batchPlanSha256 !== batchPlanSha256 ||
        pending.batchIndex !== resumeFromBatch ||
        !batches[pending.batchIndex]) {
      throw new Error(`Checkpoint incompatível: lote pendente não corresponde ao próximo lote de ${tableKey}; reconciliação interrompida.`);
    }
    const pendingBatch = batches[pending.batchIndex]!;
    const expectedBatchId = createDeterministicBatchId(batchPlanSha256, pending.batchIndex, pendingBatch);
    if (pending.batchId !== expectedBatchId || pending.rowCount !== pendingBatch.length) {
      throw new Error(`Checkpoint incompatível: fingerprint do lote pendente mudou em ${tableKey}.`);
    }

    let reconciliation: BatchReconciliationResult = "unknown";
    try {
      reconciliation = await options.reconcileBatch(pendingBatch, pending);
    } catch {
      reconciliation = "unknown";
    }

    if (reconciliation !== "committed" && reconciliation !== "not_committed") {
      reconciliation = "unknown";
    }
    if (reconciliation === "unknown") {
      cp.state = "paused_ambiguous";
      cp.updatedAt = now().toISOString();
      saveCheckpointAtomic(options.checkpointPath, cp);
      throw new Error(`Reconciliação inconclusiva para ${pending.batchId} em ${tableKey}; execução pausada sem repetir o lote.`);
    }

    const failed = [...cp.failedBatches].reverse().find((failure) =>
      failure.db === pending.db && failure.table === pending.table &&
      failure.batchIndex === pending.batchIndex && !failure.resolution
    );
    if (failed) failed.resolution = reconciliation;

    if (reconciliation === "committed") {
      confirmBatchInCheckpoint(cp, tableKey, pending.batchIndex, pendingBatch, now);
      resumeFromBatch = pending.batchIndex + 1;
    } else {
      cp.pendingBatch = null;
      cp.state = "running";
      cp.updatedAt = now().toISOString();
    }
    saveCheckpointAtomic(options.checkpointPath, cp);
  }

  if (cp.state === "paused_ambiguous" || cp.failedBatches.some((failure) => !failure.resolution)) {
    throw new Error(`Checkpoint contém lote com resultado não reconciliado em ${tableKey}. Não retome automaticamente; valide o estado remoto antes de continuar.`);
  }

  cp.targetDb = options.db;
  cp.currentTable = options.table;
  cp.batchPlanSha256 = batchPlanSha256;
  cp.state = "running";
  cp.updatedAt = now().toISOString();
  saveCheckpointAtomic(options.checkpointPath, cp);

  let executedBatches = 0;
  let skippedBatches = 0;
  let retriesUsed = 0;
  let rowsWritten = 0;

  for (let i = 0; i < batches.length; i += 1) {
    if (i < resumeFromBatch) {
      skippedBatches += 1;
      continue;
    }

    const batch = batches[i]!;
    if (cp.totalBatchesExecuted + 1 > budgetLimits.maxBatches) {
      cp.state = "circuit_open";
      cp.updatedAt = now().toISOString();
      saveCheckpointAtomic(options.checkpointPath, cp);
      throw new CircuitBreakerOpenError(`Budget exceeded: maxBatches (${budgetLimits.maxBatches}) atingido.`);
    }
    if (cp.totalRowsWritten + batch.length > budgetLimits.maxRowsWritten) {
      cp.state = "circuit_open";
      cp.updatedAt = now().toISOString();
      saveCheckpointAtomic(options.checkpointPath, cp);
      throw new CircuitBreakerOpenError(`Budget exceeded: maxRowsWritten (${budgetLimits.maxRowsWritten}) atingido.`);
    }

    const pendingMarker: PendingBatchReconciliation = {
      db: options.db,
      table: options.table,
      batchIndex: i,
      batchId: createDeterministicBatchId(batchPlanSha256, i, batch),
      batchPlanSha256,
      rowCount: batch.length,
      preparedAt: now().toISOString(),
    };
    cp.pendingBatch = pendingMarker;
    cp.updatedAt = now().toISOString();
    saveCheckpointAtomic(options.checkpointPath, cp);

    let attempt = 0;
    let succeeded = false;
    while (!succeeded) {
      try {
        await options.executeBatch(batch, i);
        succeeded = true;
        confirmBatchInCheckpoint(cp, tableKey, i, batch, now);
      } catch (err) {
        const classification = classifyExecutionError(err);
        const errorMsg = err instanceof Error ? err.message : String(err);

        if (classification !== "transient" || cp.totalRetriesUsed >= budgetLimits.maxRetries) {
          cp.consecutiveFailures += 1;
          cp.failedBatches.push({
            db: options.db,
            table: options.table,
            batchIndex: i,
            error: errorMsg,
            classification,
            timestamp: now().toISOString(),
          });
          cp.state = classification === "ambiguous"
            ? "paused_ambiguous"
            : cp.consecutiveFailures >= maxConsecutiveFailures
              ? "circuit_open"
              : "paused_error";
          cp.updatedAt = now().toISOString();
          // Keep pendingBatch: even permanent/unknown failures must be reconciled
          // before a later process is allowed to replay this batch.
          saveCheckpointAtomic(options.checkpointPath, cp);

          if (cp.consecutiveFailures >= maxConsecutiveFailures) {
            throw new CircuitBreakerOpenError(
              `Circuit breaker aberto após ${cp.consecutiveFailures} falhas consecutivas em ${tableKey}: ${errorMsg}`,
            );
          }
          throw err;
        }

        attempt += 1;
        retriesUsed += 1;
        cp.totalRetriesUsed += 1;
        cp.updatedAt = now().toISOString();
        saveCheckpointAtomic(options.checkpointPath, cp);
        const expDelay = Math.min(maxBackoffMs, baseBackoffMs * 2 ** (attempt - 1));
        const jitteredDelay = Math.floor(expDelay * (0.5 + random() * 0.5));
        await sleep(jitteredDelay);
      }
    }

    saveCheckpointAtomic(options.checkpointPath, cp);
    executedBatches += 1;
    rowsWritten += batch.length;
  }

  if (!cp.completedTables.includes(tableKey)) {
    cp.completedTables.push(tableKey);
  }
  cp.completedTablePlanSha256[tableKey] = batchPlanSha256;
  cp.lastConfirmedBatch = -1;
  cp.currentTable = null;
  cp.batchPlanSha256 = null;
  cp.state = "running";
  cp.updatedAt = now().toISOString();
  saveCheckpointAtomic(options.checkpointPath, cp);

  return { executedBatches, skippedBatches, retriesUsed, rowsWritten };
}

// -----------------------------------------------------------------------------
// Mode 3: Strict Real-Execution Authorization Guard
// -----------------------------------------------------------------------------

function isValidApprovedOfflineBudgetLimits(
  limits: Partial<OfflineBudgetLimits> | null | undefined,
): limits is OfflineBudgetLimits {
  return Boolean(
    limits &&
    isPositiveSafeInt(limits.maxEstimatedOps) &&
    isPositiveSafeInt(limits.maxRowsRead) &&
    isPositiveSafeInt(limits.maxRowsWritten) &&
    isPositiveSafeInt(limits.maxBatches) &&
    typeof limits.maxRetries === "number" &&
    Number.isSafeInteger(limits.maxRetries) &&
    limits.maxRetries >= 0
  );
}

export function validateRealExecutionAuthorization(
  request: RealExecutionAuthorizationRequest,
): AuthorizationCheckResult {
  const blockers: string[] = [];
  const passedChecks: string[] = [];

  if (REAL_EXECUTION_LOCKED_PENDING_AUDIT && !request.unlockAuditLock) {
    blockers.push(
      "Trava de auditoria ativa: REAL_EXECUTION_LOCKED_PENDING_AUDIT = true (execução real desabilitada nesta entrega).",
    );
  } else if (REAL_EXECUTION_LOCKED_PENDING_AUDIT && request.unlockAuditLock) {
    blockers.push(
      "Trava de auditoria em código (const REAL_EXECUTION_LOCKED_PENDING_AUDIT = true) impede execução real mesmo com flag.",
    );
  }

  if (request.mode !== "EXECUTE") {
    blockers.push(`Modo inválido para execução real: ${request.mode}.`);
  } else {
    passedChecks.push("mode=EXECUTE");
  }

  if (request.confirm !== true) {
    blockers.push("Confirmação explícita ausente (--confirm).");
  } else {
    passedChecks.push("confirm=true");
  }

  if (request.confirmFourDbs !== FOUR_DB_CONFIRMATION_TOKEN) {
    blockers.push(`Confirmação dos 4 bancos ausente ou inválida (esperado: ${FOUR_DB_CONFIRMATION_TOKEN}).`);
  } else {
    passedChecks.push("confirmFourDbs=HIKARI_PRINCIPAL_FOUR_DBS");
  }

  if (!isNonEmptyString(request.explicitAuthorization)) {
    blockers.push("Autorização explícita ausente (--authorization=<token/registro>).");
  } else {
    passedChecks.push("explicitAuthorization");
  }

  // Backup verification covering all 4 DBs
  const manifestDbs = request.backupManifest?.dbs;
  if (!request.backupManifest || !isNonEmptyString(request.backupManifest.verifiedAt) || !manifestDbs) {
    blockers.push("Manifesto de backup verificado dos 4 bancos ausente.");
  } else {
    const missingOrUnverified = FOUR_DB_TARGET_NAMES.filter((db) => {
      const entry = manifestDbs[db];
      return !entry || entry.verified !== true || !/^[a-f0-9]{64}$/i.test(String(entry.sha256 ?? ""));
    });
    if (missingOrUnverified.length > 0) {
      blockers.push(`Backup não verificado para: ${missingOrUnverified.join(", ")}.`);
    } else {
      passedChecks.push("backupManifest=4/4_verified");
    }
  }

  // Approved consumption limits
  const limits = request.approvedLimits;
  const limitsAreValid = isValidApprovedOfflineBudgetLimits(limits);
  if (!limitsAreValid) {
    blockers.push("Limites aprovados de consumo (ops/read/write/batches/retries) ausentes ou inválidos.");
  } else {
    const approvedLimitResolution = resolveOfflineBudgetLimits(limits);
    if (approvedLimitResolution.violations.length > 0) {
      blockers.push(
        `Limites aprovados ultrapassam os tetos conservadores Free: ${approvedLimitResolution.violations.join(" ")}`,
      );
    }
  }

  if (!limitsAreValid) {
    // The missing/invalid limits blocker above is sufficient.
  } else if (!request.plan) {
    blockers.push("Plano de dry-run (Mode 2) ausente para comparar contra os limites aprovados.");
  } else if (
    request.plan.ok !== true ||
    request.plan.executionApprovalEligible !== true ||
    !Array.isArray(request.plan.missingExistingRowCountTables) ||
    request.plan.missingExistingRowCountTables.length > 0
  ) {
    blockers.push("Plano dry-run não aprovado: há contagens existentes ausentes/inválidas ou outros bloqueios de planejamento.");
  } else {
    const exceeded: string[] = [];
    if (request.plan.totals.estimatedTotalOpsWithLogicalBackup > limits.maxEstimatedOps) {
      exceeded.push("maxEstimatedOps");
    }
    const rowsReadWithBackup =
      request.plan.totals.estimatedRowsReadWithLogicalBackup ??
      request.plan.totals.estimatedRowsRead +
        (request.plan.totals.estimatedLogicalBackupReads ?? 0);
    if (rowsReadWithBackup > limits.maxRowsRead) {
      exceeded.push("maxRowsRead (including logical backup)");
    }
    if (
      request.plan.totals.estimatedRowsWritten + request.plan.totals.estimatedIndexWriteAmplification >
      limits.maxRowsWritten
    ) {
      exceeded.push("maxRowsWritten");
    }
    if (request.plan.totals.estimatedTotalBatches > limits.maxBatches) {
      exceeded.push("maxBatches");
    }
    if (exceeded.length > 0) {
      blockers.push(`Plano excede os limites aprovados: ${exceeded.join(", ")}.`);
    } else {
      passedChecks.push("approvedLimits=within_plan");
    }
  }

  // Require all four explicit destinations, validate each logical identity,
  // and compare canonical endpoints (libsql:// and https:// are aliases).
  const legacyUrl = request.env?.TURSO_CATALOG_DATABASE_URL?.trim();
  const targetUrlEnvNames: Record<FourDbLogicalName, string> = {
    "hikari-catalog-principal": "TURSO_CATALOG_PRIMARY_DATABASE_URL",
    "hikari-entities": "TURSO_ENTITIES_DATABASE_URL",
    "hikari-episodes": "TURSO_EPISODES_DATABASE_URL",
    "hikari-public-read": "TURSO_PUBLIC_READ_DATABASE_URL",
  };
  const configuredUrls = new Map<FourDbLogicalName, string>();
  const normalizedUrls: string[] = [];

  for (const db of FOUR_DB_TARGET_NAMES) {
    const rawUrl = (
      request.targetUrls?.[db] ?? request.env?.[targetUrlEnvNames[db]] ?? ""
    ).trim();
    if (!rawUrl) {
      blockers.push(`URL de destino ausente para ${db}.`);
      continue;
    }
    try {
      assertTursoUrlMatchesDatabase(rawUrl, db);
      configuredUrls.set(db, rawUrl);
      normalizedUrls.push(normalizeTursoTargetUrl(rawUrl));
    } catch (error) {
      blockers.push(
        error instanceof Error
          ? error.message
          : `URL de destino inválida para ${db}.`,
      );
    }
  }

  if (normalizedUrls.length !== new Set(normalizedUrls).size) {
    blockers.push("URLs duplicadas detectadas entre os 4 bancos de destino após normalização.");
  }

  const primaryUrl = configuredUrls.get("hikari-catalog-principal");
  let legacyUrlIsDistinct = true;
  if (legacyUrl && primaryUrl) {
    try {
      if (normalizeTursoTargetUrl(legacyUrl) === normalizeTursoTargetUrl(primaryUrl)) {
        legacyUrlIsDistinct = false;
        blockers.push("URL de hikari-catalog-principal coincide com o banco legado TURSO_CATALOG_DATABASE_URL.");
      }
    } catch {
      legacyUrlIsDistinct = false;
      blockers.push("URL do banco legado TURSO_CATALOG_DATABASE_URL é inválida.");
    }
  }

  if (
    configuredUrls.size === FOUR_DB_TARGET_NAMES.length &&
    normalizedUrls.length === FOUR_DB_TARGET_NAMES.length &&
    legacyUrlIsDistinct
  ) {
    passedChecks.push("fourDistinctTargetUrls");
  }

  return {
    allowed: blockers.length === 0,
    auditLockActive: REAL_EXECUTION_LOCKED_PENDING_AUDIT,
    blockers,
    passedChecks,
  };
}

export function assertRealExecutionAuthorized(request: RealExecutionAuthorizationRequest): void {
  const result = validateRealExecutionAuthorization(request);
  if (!result.allowed) {
    throw new OfflineExecutionBlockedError(result.blockers, result.passedChecks);
  }
}

export function getExpectedIndexSummary(): Record<FourDbLogicalName, number> {
  return {
    "hikari-catalog-principal": TURSO_CATALOG_PRIMARY_EXPECTED_INDEXES.length,
    "hikari-entities": EXPECTED_ENTITIES_INDEXES.length,
    "hikari-episodes": TURSO_EPISODES_EXPECTED_INDEXES.length,
    "hikari-public-read": TURSO_PUBLIC_READ_EXPECTED_INDEXES.length,
  };
}

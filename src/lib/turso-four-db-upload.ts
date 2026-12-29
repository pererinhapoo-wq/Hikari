import { z } from "zod";

export const FOUR_DB_CONFIRMATION_TOKEN = "HIKARI_PRINCIPAL_FOUR_DBS" as const;

export const FOUR_DB_TARGET_NAMES = [
  "hikari-catalog-principal",
  "hikari-entities",
  "hikari-episodes",
  "hikari-public-read",
] as const;

export type FourDbLogicalName = (typeof FOUR_DB_TARGET_NAMES)[number];

export interface FourDbSlotDefinition {
  db: FourDbLogicalName;
  expectedFileName: string;
  label: string;
  description: string;
  urlEnvVar: string;
  tokenEnvVar: string;
  requiredTables: readonly string[];
  preservedControlTables: readonly string[];
  insertOrder: readonly string[];
  deleteOrder: readonly string[];
  hasFts5: boolean;
}

/**
 * Fixed one-to-one mapping between each local SQLite file and its existing Turso database.
 * Never creates new databases or accepts dynamic target URLs from the browser.
 */
export const FOUR_DB_SLOTS: readonly FourDbSlotDefinition[] = [
  {
    db: "hikari-catalog-principal",
    expectedFileName: "catalog.db",
    label: "Catálogo Principal",
    description: "Animes, aliases e índice FTS5 de busca.",
    urlEnvVar: "TURSO_CATALOG_PRIMARY_DATABASE_URL",
    tokenEnvVar: "TURSO_CATALOG_PRIMARY_AUTH_TOKEN",
    requiredTables: [
      "catalog_anime",
      "anime_alias",
      "catalog_anime_id_alias",
      "catalog_anime_fts",
    ],
    preservedControlTables: ["_turso_migrations", "turso_sync_state"],
    insertOrder: ["catalog_anime", "anime_alias", "catalog_anime_id_alias"],
    deleteOrder: ["catalog_anime_id_alias", "anime_alias", "catalog_anime"],
    hasFts5: true,
  },
  {
    db: "hikari-entities",
    expectedFileName: "entities.db",
    label: "Entidades",
    description: "Personagens, dubladores, staff, estúdios e empresas.",
    urlEnvVar: "TURSO_ENTITIES_DATABASE_URL",
    tokenEnvVar: "TURSO_ENTITIES_AUTH_TOKEN",
    requiredTables: [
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
    preservedControlTables: ["_turso_migrations"],
    insertOrder: [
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
    deleteOrder: [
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
    hasFts5: false,
  },
  {
    db: "hikari-episodes",
    expectedFileName: "episodes.db",
    label: "Episódios",
    description: "Temporadas e episódios normalizados.",
    urlEnvVar: "TURSO_EPISODES_DATABASE_URL",
    tokenEnvVar: "TURSO_EPISODES_AUTH_TOKEN",
    requiredTables: ["catalog_season", "catalog_episode"],
    preservedControlTables: ["_turso_migrations", "turso_sync_state"],
    insertOrder: ["catalog_season", "catalog_episode"],
    deleteOrder: ["episode_sources", "catalog_episode", "catalog_season"],
    hasFts5: false,
  },
  {
    db: "hikari-public-read",
    expectedFileName: "public-read.db",
    label: "Leitura Pública",
    description: "Projeções desnormalizadas para leitura rápida.",
    urlEnvVar: "TURSO_PUBLIC_READ_DATABASE_URL",
    tokenEnvVar: "TURSO_PUBLIC_READ_AUTH_TOKEN",
    requiredTables: [
      "public_anime_projection",
      "public_anime_alias_projection",
      "public_episode_projection",
    ],
    preservedControlTables: ["_turso_migrations"],
    insertOrder: [
      "public_anime_projection",
      "public_anime_alias_projection",
      "public_episode_projection",
    ],
    deleteOrder: [
      "public_episode_projection",
      "public_anime_alias_projection",
      "public_anime_projection",
    ],
    hasFts5: false,
  },
] as const;

export const FOUR_DB_SLOT_BY_NAME: Readonly<Record<FourDbLogicalName, FourDbSlotDefinition>> = {
  "hikari-catalog-principal": FOUR_DB_SLOTS[0],
  "hikari-entities": FOUR_DB_SLOTS[1],
  "hikari-episodes": FOUR_DB_SLOTS[2],
  "hikari-public-read": FOUR_DB_SLOTS[3],
};

export const FILE_NAME_TO_DB: Readonly<Record<string, FourDbLogicalName>> = {
  "catalog.db": "hikari-catalog-principal",
  "entities.db": "hikari-entities",
  "episodes.db": "hikari-episodes",
  "public-read.db": "hikari-public-read",
};

/** Exact FK-safe insert order matching src/lib/kitsu-import/offline-four-db.ts. */
export const FK_SAFE_INSERT_ORDER: Readonly<Record<FourDbLogicalName, readonly string[]>> = {
  "hikari-catalog-principal": FOUR_DB_SLOT_BY_NAME["hikari-catalog-principal"].insertOrder,
  "hikari-entities": FOUR_DB_SLOT_BY_NAME["hikari-entities"].insertOrder,
  "hikari-episodes": FOUR_DB_SLOT_BY_NAME["hikari-episodes"].insertOrder,
  "hikari-public-read": FOUR_DB_SLOT_BY_NAME["hikari-public-read"].insertOrder,
};

/** Exact FK-safe delete order matching src/lib/kitsu-import/offline-four-db.ts. */
export const FK_SAFE_DELETE_ORDER: Readonly<Record<FourDbLogicalName, readonly string[]>> = {
  "hikari-catalog-principal": FOUR_DB_SLOT_BY_NAME["hikari-catalog-principal"].deleteOrder,
  "hikari-entities": FOUR_DB_SLOT_BY_NAME["hikari-entities"].deleteOrder,
  "hikari-episodes": FOUR_DB_SLOT_BY_NAME["hikari-episodes"].deleteOrder,
  "hikari-public-read": FOUR_DB_SLOT_BY_NAME["hikari-public-read"].deleteOrder,
};

/** Primary keys for every content table across the four databases. */
export const TABLE_PRIMARY_KEYS: Readonly<Record<string, readonly string[]>> = {
  catalog_anime: ["id"],
  anime_alias: ["anime_id", "alias_norm"],
  catalog_anime_id_alias: ["old_id"],
  catalog_character: ["id"],
  catalog_studio: ["id"],
  catalog_company: ["id"],
  catalog_person: ["id"],
  anime_character: ["animeId", "characterId"],
  character_voice_actor: ["animeId", "characterId", "personId", "language"],
  anime_studio: ["animeId", "studioId"],
  anime_company: ["animeId", "companyId", "role"],
  anime_staff: ["animeId", "personId", "role"],
  catalog_season: ["animeId", "number"],
  catalog_episode: ["id"],
  public_anime_projection: ["anime_id"],
  public_anime_alias_projection: ["old_id"],
  public_episode_projection: ["episode_id"],
};

/** All six search triggers expected on hikari-catalog-principal. */
export const CATALOG_SEARCH_TRIGGER_NAMES = [
  "catalog_anime_fts_ai",
  "catalog_anime_fts_au",
  "catalog_anime_fts_ad",
  "anime_alias_fts_ai",
  "anime_alias_fts_au",
  "anime_alias_fts_ad",
] as const;

export type CatalogSearchTriggerName = (typeof CATALOG_SEARCH_TRIGGER_NAMES)[number];

/** Canonical FTS5 combined_text SQL expression verified against validate-turso-staging-fts5.ts. */
export const CATALOG_FTS5_COMBINED_TEXT_EXPR = `trim(
  COALESCE(a."search_blob", '') || char(10) ||
  COALESCE(a."title_norm", '') || char(10) ||
  COALESCE(a."title", '') || char(10) ||
  COALESCE(a."titleRomaji", '') || char(10) ||
  COALESCE(a."titleEnglish", '') || char(10) ||
  COALESCE(a."titleNative", '') || char(10) ||
  COALESCE((
    SELECT group_concat(_aa_ord."pair", char(10))
    FROM (
      SELECT COALESCE(aa."alias", '') || char(10) || COALESCE(aa."alias_norm", '') AS "pair"
      FROM "anime_alias" aa
      WHERE aa."anime_id" = a."id"
      ORDER BY aa."alias_norm" ASC, aa."alias" ASC
    ) AS _aa_ord
  ), ''),
  char(10) || ' '
)`;

export interface UploadBatchConfig {
  batchSize: number;
  maxStatementsPerBatch: number;
  maxParamsPerBatch: number;
  maxPayloadBytesPerBatch: number;
}

export const UPLOAD_BATCH_CONFIG: UploadBatchConfig = {
  batchSize: 125,
  maxStatementsPerBatch: 150,
  maxParamsPerBatch: 900,
  maxPayloadBytesPerBatch: 256 * 1024, // 256 KiB per HTTP batch request
};

export const SAFE_SQLITE_IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function isValidSqliteIdentifier(value: string): boolean {
  return SAFE_SQLITE_IDENTIFIER_RE.test(value);
}

/**
 * Normalizes SQLite DDL from sqlite_master so cosmetic whitespace/quotes/trailing
 * semicolons do not cause false-positive schema drift errors.
 */
export function normalizeSqliteObjectSql(sql: string): string {
  return sql
    .replace(/--[^\n\r]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/;+\s*$/g, "")
    .replace(/\s+/g, " ")
    .replace(/\s*\(\s*/g, "(")
    .replace(/\s*\)\s*/g, ")")
    .replace(/\s*,\s*/g, ",")
    .replace(/\s*=\s*/g, "=")
    .trim();
}

/** Browser- and Node-safe UTF-8 byte length calculation. */
export function utf8ByteLength(input: string): number {
  return new TextEncoder().encode(input).byteLength;
}

/**
 * JSON-safe wire encoding for SQLite cell values so Uint8Array blobs and bigint
 * integers round-trip losslessly between the browser worker and server routes.
 */
export type EncodedSqlValue =
  | null
  | string
  | number
  | { __hikariType: "bytes"; base64: string }
  | { __hikariType: "bigint"; value: string };

export const EncodedSqlValueSchema = z.union([
  z.null(),
  z.string(),
  z.number().refine((n) => Number.isFinite(n), "Número não finito não suportado."),
  z.object({
    __hikariType: z.literal("bytes"),
    base64: z.string().max(UPLOAD_BATCH_CONFIG.maxPayloadBytesPerBatch * 2),
  }),
  z.object({
    __hikariType: z.literal("bigint"),
    value: z.string().regex(/^-?\d+$/, "BigInt inválido."),
  }),
]);

function uint8ArrayToBase64(bytes: Uint8Array): string {
  if (typeof btoa === "function") {
    let binary = "";
    for (let i = 0; i < bytes.length; i += 1) {
      binary += String.fromCharCode(bytes[i]!);
    }
    return btoa(binary);
  }
  return Buffer.from(bytes).toString("base64");
}

function base64ToUint8Array(base64: string): Uint8Array {
  if (typeof atob === "function") {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }
  return new Uint8Array(Buffer.from(base64, "base64"));
}

export function encodeSqlValue(value: unknown): EncodedSqlValue {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error("Valor numérico não finito encontrado no SQLite.");
    }
    return value;
  }
  if (typeof value === "bigint") {
    return { __hikariType: "bigint", value: value.toString() };
  }
  if (value instanceof Uint8Array) {
    return { __hikariType: "bytes", base64: uint8ArrayToBase64(value) };
  }
  throw new Error(`Tipo SQLite não suportado: ${typeof value}`);
}

export function decodeSqlValue(value: EncodedSqlValue): string | number | bigint | Uint8Array | null {
  if (value === null) return null;
  if (typeof value === "string" || typeof value === "number") return value;
  if (value.__hikariType === "bigint") return BigInt(value.value);
  return base64ToUint8Array(value.base64);
}

export const SchemaObjectEntrySchema = z.object({
  type: z.enum(["table", "index", "trigger", "view"]),
  name: z.string().min(1).max(200),
  table: z.string().min(1).max(200),
  sql: z.string().min(1).max(20_000),
});

export type SchemaObjectEntry = z.infer<typeof SchemaObjectEntrySchema>;

export const FourDbNameSchema = z.enum(FOUR_DB_TARGET_NAMES);

export const LocalDbSnapshotSchema = z.object({
  db: FourDbNameSchema,
  fileName: z.string().min(1).max(255),
  fileSizeBytes: z.number().int().positive(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/i, "SHA-256 inválido."),
  integrityCheck: z.literal("ok"),
  foreignKeyViolations: z.literal(0),
  schemaObjects: z.array(SchemaObjectEntrySchema).max(500),
  rowCounts: z.record(z.string(), z.number().int().min(0)),
  fts5RowCount: z.number().int().min(0).optional(),
  fts5IntegrityCheck: z.enum(["ok", "not_applicable"]).optional(),
});

export type LocalDbSnapshot = z.infer<typeof LocalDbSnapshotSchema>;

export const SchemaCheckRequestSchema = z.object({
  snapshots: z.object({
    "hikari-catalog-principal": LocalDbSnapshotSchema,
    "hikari-entities": LocalDbSnapshotSchema,
    "hikari-episodes": LocalDbSnapshotSchema,
    "hikari-public-read": LocalDbSnapshotSchema,
  }),
});

export type SchemaCheckRequest = z.infer<typeof SchemaCheckRequestSchema>;

export const ResetRequestSchema = z.object({
  confirmationToken: z.literal(FOUR_DB_CONFIRMATION_TOKEN),
  runId: z.string().min(8).max(128),
  sourceFingerprintSha256: z.string().regex(/^[a-f0-9]{64}$/i),
  db: FourDbNameSchema,
  snapshot: LocalDbSnapshotSchema,
});

export type ResetRequest = z.infer<typeof ResetRequestSchema>;

export const BatchUploadRequestSchema = z.object({
  runId: z.string().min(8).max(128),
  db: FourDbNameSchema,
  table: z.string().min(1).max(128),
  batchIndex: z.number().int().min(0),
  columns: z.array(z.string().regex(SAFE_SQLITE_IDENTIFIER_RE)).min(1).max(120),
  rows: z.array(z.array(EncodedSqlValueSchema)).min(1).max(UPLOAD_BATCH_CONFIG.maxStatementsPerBatch),
});

export type BatchUploadRequest = z.infer<typeof BatchUploadRequestSchema>;

export const ReconcileBatchRequestSchema = BatchUploadRequestSchema;
export type ReconcileBatchRequest = z.infer<typeof ReconcileBatchRequestSchema>;

export const Fts5RebuildRequestSchema = z.object({
  runId: z.string().min(8).max(128),
  expectedAnimeCount: z.number().int().min(0),
});

export type Fts5RebuildRequest = z.infer<typeof Fts5RebuildRequestSchema>;

export const VerifyRequestSchema = z.object({
  runId: z.string().min(8).max(128),
  expectedCounts: z.object({
    "hikari-catalog-principal": z.record(z.string(), z.number().int().min(0)),
    "hikari-entities": z.record(z.string(), z.number().int().min(0)),
    "hikari-episodes": z.record(z.string(), z.number().int().min(0)),
    "hikari-public-read": z.record(z.string(), z.number().int().min(0)),
  }),
  expectedFts5Count: z.number().int().min(0),
  expectedSchemaObjects: z
    .object({
      "hikari-catalog-principal": z.array(SchemaObjectEntrySchema).max(500),
      "hikari-entities": z.array(SchemaObjectEntrySchema).max(500),
      "hikari-episodes": z.array(SchemaObjectEntrySchema).max(500),
      "hikari-public-read": z.array(SchemaObjectEntrySchema).max(500),
    })
    .optional(),
});

export type VerifyRequest = z.infer<typeof VerifyRequestSchema>;

export interface PreflightDbStatus {
  db: FourDbLogicalName;
  expectedFileName: string;
  label: string;
  configured: boolean;
  connected: boolean;
  endpointVerified: boolean;
  tables: string[];
  tableCount: number;
  indexCount: number;
  triggerCount: number;
  missingRequiredTables: string[];
  existingRowCounts: Record<string, number>;
  fts5Present?: boolean;
  fts5RowCount?: number;
  error?: string;
}

export interface PreflightResponse {
  ok: boolean;
  checkedAt: string;
  databases: PreflightDbStatus[];
  blockers: string[];
}

export interface SchemaDiffResult {
  db: FourDbLogicalName;
  compatible: boolean;
  missing: string[];
  unexpected: string[];
  changed: string[];
  controlTablesPreserved: string[];
  remoteTriggerCount: number;
  remoteIndexCount: number;
  error?: string;
}

export interface SchemaCheckResponse {
  ok: boolean;
  checkedAt: string;
  sourceFingerprintSha256: string;
  results: SchemaDiffResult[];
  blockers: string[];
}

export interface ResetResponse {
  ok: boolean;
  db: FourDbLogicalName;
  deletedTables: Array<{ table: string; deletedRows: number }>;
  triggersPreserved: number;
  triggersSuspended: boolean;
  error?: string;
}

export type BatchErrorClassification = "transient" | "ambiguous" | "permanent";

export interface BatchUploadResponse {
  ok: boolean;
  db: FourDbLogicalName;
  table: string;
  batchIndex: number;
  insertedRows: number;
  classification?: BatchErrorClassification;
  error?: string;
}

export interface ReconcileBatchResponse {
  ok: boolean;
  db: FourDbLogicalName;
  table: string;
  batchIndex: number;
  status: "committed" | "not_committed" | "unknown";
  foundRows: number;
  expectedRows: number;
  reason?: string;
}

export interface Fts5RebuildResponse {
  ok: boolean;
  integrityCheck: "ok" | "failed";
  indexedRows: number;
  expectedRows: number;
  triggersVerified: string[];
  triggersMissing: string[];
  triggersExactMatch: boolean;
  error?: string;
}

export interface VerifyDbResult {
  db: FourDbLogicalName;
  ok: boolean;
  counts: Record<string, { expected: number; actual: number; match: boolean }>;
  indexCount: number;
  triggerCount: number;
  missingTriggers: string[];
  schemaCompatible?: boolean;
  schemaIssues?: string[];
  fts5?: {
    expected: number;
    actual: number;
    integrityCheck: "ok" | "failed";
    match: boolean;
  };
  error?: string;
}

export interface VerifyResponse {
  ok: boolean;
  verified: boolean;
  checkedAt: string;
  results: VerifyDbResult[];
  blockers: string[];
}

/**
 * Classifies upload/batch errors conservatively:
 * - "transient": rate limit / lock — safe to retry with backoff.
 * - "ambiguous": timeout / network drop / 5xx — MUST reconcile before retrying.
 * - "permanent": constraint / auth / schema / validation — stop immediately.
 */
export function classifyBatchError(error: unknown, httpStatus?: number): BatchErrorClassification {
  if (httpStatus === 429) return "transient";
  if (httpStatus === 401 || httpStatus === 403 || httpStatus === 400 || httpStatus === 409 || httpStatus === 413) {
    return "permanent";
  }
  if (httpStatus && httpStatus >= 500) return "ambiguous";

  const msg = (error instanceof Error ? error.message : String(error)).toLowerCase();
  const permanentPatterns = [
    "sqlite_constraint",
    "unique constraint",
    "foreign key constraint",
    "syntax error",
    "no such table",
    "no such column",
    "check constraint",
    "unauthorized",
    "forbidden",
    "invalid auth token",
    "schema",
    "credenciais",
  ];
  if (permanentPatterns.some((pattern) => msg.includes(pattern))) return "permanent";

  const transientPatterns = [
    "429",
    "too many requests",
    "rate limit",
    "sqlite_busy",
    "database is locked",
  ];
  if (transientPatterns.some((pattern) => msg.includes(pattern))) return "transient";

  const ambiguousPatterns = [
    "timeout",
    "timed out",
    "etimedout",
    "econnreset",
    "network",
    "fetch failed",
    "abort",
    "500",
    "502",
    "503",
    "504",
  ];
  if (ambiguousPatterns.some((pattern) => msg.includes(pattern))) return "ambiguous";

  return "permanent";
}

/** Computes a deterministic composite fingerprint across all four SQLite SHA-256 digests. */
export async function computeCombinedFingerprint(
  fileHashes: Record<FourDbLogicalName, string>,
): Promise<string> {
  const canonical = FOUR_DB_TARGET_NAMES.map((db) => `${db}:${fileHashes[db].toLowerCase()}`).join("|");
  const data = new TextEncoder().encode(canonical);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Pure schema comparison helper shared between server routes and tests.
 * Ignores SQLite internal tables/indexes and FTS5 shadow tables, plus control
 * tables (_turso_migrations / turso_sync_state) that are intentionally preserved.
 */
export function compareSchemaObjects(
  db: FourDbLogicalName,
  expectedObjects: readonly SchemaObjectEntry[],
  actualObjects: readonly SchemaObjectEntry[],
): SchemaDiffResult {
  const slot = FOUR_DB_SLOT_BY_NAME[db];
  const preservedSet = new Set(slot.preservedControlTables);
  const isIgnoredObject = (obj: SchemaObjectEntry): boolean => {
    if (obj.name.startsWith("sqlite_")) return true;
    if (preservedSet.has(obj.name) || preservedSet.has(obj.table)) return true;
    if (db === "hikari-catalog-principal" && obj.type === "table" && obj.name.startsWith("catalog_anime_fts_")) {
      return true;
    }
    return false;
  };

  const expectedMap = new Map<string, { obj: SchemaObjectEntry; normalizedSql: string }>();
  for (const obj of expectedObjects) {
    if (isIgnoredObject(obj)) continue;
    expectedMap.set(`${obj.type}:${obj.name}`, {
      obj,
      normalizedSql: normalizeSqliteObjectSql(obj.sql),
    });
  }

  const actualMap = new Map<string, { obj: SchemaObjectEntry; normalizedSql: string }>();
  const controlTablesPreserved: string[] = [];
  let remoteTriggerCount = 0;
  let remoteIndexCount = 0;

  for (const obj of actualObjects) {
    if (obj.type === "table" && preservedSet.has(obj.name)) {
      controlTablesPreserved.push(obj.name);
    }
    if (isIgnoredObject(obj)) continue;
    if (obj.type === "trigger") remoteTriggerCount += 1;
    if (obj.type === "index") remoteIndexCount += 1;
    actualMap.set(`${obj.type}:${obj.name}`, {
      obj,
      normalizedSql: normalizeSqliteObjectSql(obj.sql),
    });
  }

  const missing: string[] = [];
  const unexpected: string[] = [];
  const changed: string[] = [];

  for (const [key, expected] of expectedMap) {
    const actual = actualMap.get(key);
    if (!actual) {
      missing.push(`${expected.obj.type} ${expected.obj.name}`);
      continue;
    }
    if (expected.obj.table !== actual.obj.table || expected.normalizedSql !== actual.normalizedSql) {
      changed.push(`${expected.obj.type} ${expected.obj.name}`);
    }
  }

  for (const [key, actual] of actualMap) {
    if (!expectedMap.has(key)) {
      unexpected.push(`${actual.obj.type} ${actual.obj.name}`);
    }
  }

  return {
    db,
    compatible: missing.length === 0 && unexpected.length === 0 && changed.length === 0,
    missing,
    unexpected,
    changed,
    controlTablesPreserved: controlTablesPreserved.sort(),
    remoteTriggerCount,
    remoteIndexCount,
  };
}

/**
 * Deterministic resumable checkpoint persisted in browser localStorage.
 * Stores ONLY hashes, progress indices, and table statuses — never credentials or URLs.
 */
export interface TursoUploadCheckpoint {
  version: 1;
  runId: string;
  sourceFingerprintSha256: string;
  fileHashes: Record<FourDbLogicalName, string>;
  fileSizes: Record<FourDbLogicalName, number>;
  startedAt: string;
  updatedAt: string;
  state: "running" | "paused_error" | "paused_ambiguous" | "completed" | "verified";
  resetCompletedDbs: FourDbLogicalName[];
  completedTables: string[]; // "db:table"
  lastConfirmedBatchByTable: Record<string, number>;
  confirmedRowsByTable: Record<string, number>;
  fts5Rebuilt: boolean;
  verified: boolean;
  pendingBatch?: {
    db: FourDbLogicalName;
    table: string;
    batchIndex: number;
  } | null;
  lastError?: string | null;
}

export const TURSO_UPLOAD_CHECKPOINT_STORAGE_KEY = "hikari:admin:turso-four-db-upload-checkpoint:v1";

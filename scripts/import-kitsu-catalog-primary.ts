import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createClient, type Client, type InStatement } from "@libsql/client/web";
import {
  TURSO_CATALOG_PRIMARY_ENTITY_TABLES,
  verifyTursoCatalogPrimaryReadiness,
} from "../src/lib/turso-catalog-config";
import { readTursoCatalogPrimaryConfig } from "../src/lib/turso-catalog";
import { verifyTursoCatalogSearchFts5Integrity } from "../src/lib/turso-schema.server";
import {
  exportDatabaseLogicalDump,
  restoreAndVerifyDumpInIsolation,
  sha256File,
  sha256String,
  type RestoreEvidenceDocument,
} from "../src/lib/kitsu-import/backup-restore.server";
import {
  KitsuApiClient,
  sanitizeKitsuErrorMessage,
} from "../src/lib/kitsu-import/kitsu-client.server";
import { mapKitsuAnimeBundle } from "../src/lib/kitsu-import/mapper";
import {
  createReadOnlyClientProxy,
  createTransactionalClientProxy,
} from "../src/lib/kitsu-import/importer.server";
import type { CatalogAnimeRecord } from "../src/lib/kitsu-import/types";

export const KITSU_STAGE_1_ID = "etapa_1_catalog" as const;
export const KITSU_STAGE_1_TARGET_DB = "hikari-catalog" as const;
export const KITSU_STAGE_1_CHECKPOINT_VERSION = 1 as const;

export interface KitsuStage1FailedAnimeEntry {
  kitsuId: number;
  canonicalId: string;
  error: string;
}

export interface KitsuStage1Checkpoint {
  stage: typeof KITSU_STAGE_1_ID;
  targetDb: typeof KITSU_STAGE_1_TARGET_DB;
  version: typeof KITSU_STAGE_1_CHECKPOINT_VERSION;
  mode: "DRY_RUN" | "EXECUTE";
  startedAt: string;
  updatedAt: string;
  nextPageUrl: string | null;
  pagesCompleted: number;
  /** IDs efetivamente gravados e confirmados em hikari-catalog (sempre vazio em DRY_RUN). */
  persistedAnimeIds: string[];
  /** IDs apenas simulados em DRY_RUN (nunca tratados como gravados). */
  dryRunSimulatedAnimeIds: string[];
  /** Animes que falharam antes ou durante a gravação (reprocessados na retomada). */
  failedAnimes: KitsuStage1FailedAnimeEntry[];
  pendingAnimes: Array<{ kitsuId: number; canonicalId: string; reason: string }>;
  conflicts: CatalogPrimaryConflictEntry[];
  listPaginationIncomplete: boolean;
  partial: boolean;
  completed: boolean;
}

export interface Stage1PreflightReport {
  stage: typeof KITSU_STAGE_1_ID;
  targetDb: typeof KITSU_STAGE_1_TARGET_DB;
  checkedAt: string;
  fullCatalogCollected: false;
  mutationsExecuted: 0;
  credentialsConfigured: boolean;
  credentialsReason: string;
  kitsuReachable: boolean;
  kitsuMetaCount: number | null;
  estimatedPagesAtLimit20: number | null;
  kitsuSampleUrl: string;
  kitsuError: string | null;
  readiness: {
    ready: boolean;
    currentVersion: number;
    expectedVersion: number;
    errorMessage?: string;
  } | null;
  actualDbCounts: CatalogPrimaryActualDbCounts | null;
  ok: boolean;
  blockingIssues: string[];
}

const ALLOWED_FLAGS = new Set([
  "--preflight",
  "--dry-run",
  "--backup-only",
  "--execute",
  "--confirm",
  "--resume",
  "--save-checkpoint",
]);

const ALLOWED_VALUE_PREFIXES = [
  "--max-pages=",
  "--anime-ids=",
  "--checkpoint=",
  "--report=",
  "--output-dir=",
  "--backup-manifest=",
  "--batch-id=",
  "--min-delay-ms=",
  "--max-retries=",
  "--base-backoff-ms=",
  "--timeout-ms=",
] as const;

const MAX_FULL_CATALOG_PAGES = 5000;
const STAGE1_DEFAULT_MIN_DELAY_MS = 250;
const STAGE1_DEFAULT_MAX_RETRIES = 4;
const STAGE1_DEFAULT_BASE_BACKOFF_MS = 500;
const STAGE1_DEFAULT_TIMEOUT_MS = 15_000;
const STAGE1_FINAL_VERIFICATION_TIMEOUT_MS = 30_000;
const STAGE1_PREFLIGHT_SAMPLE_PATH =
  "/anime?sort=id&page[limit]=1&page[offset]=0&include=categories,genres,mappings";
/**
 * Campos exclusivos do Hikari em catalog_anime (inexistentes no Kitsu).
 * Nunca são sobrescritos por ON CONFLICT("id") DO UPDATE.
 */
export const EXCLUSIVE_HIKARI_FIELDS = [
  "country_of_origin",
  "trending",
  "archived_at",
  "episode_history",
  "duplicate_of_id",
  "show_in_recent",
] as const;

/**
 * Campos manuais/administrativos protegidos em registros existentes.
 * Em INSERT de registro novo, hidden inicia com o sinal nsfw do Kitsu (0|1) e createdAt recebe nowIso;
 * em UPDATE de registro existente, nenhum dos dois é sobrescrito.
 */
export const PROTECTED_MANUAL_FIELDS = [
  "hidden",
  "createdAt",
] as const;

/**
 * Campos de propriedade do Kitsu em catalog_anime.
 * Quando o Kitsu fornece valor válido (não nulo / não vazio / != "[]"), o valor atual do Kitsu
 * prevalece e atualiza o registro existente. Quando o Kitsu omite o campo (null / vazio / "[]"),
 * o valor já salvo é mantido para não apagar dados válidos nem inventar informações ausentes.
 */
export const KITSU_OWNED_CATALOG_FIELDS: ReadonlyArray<keyof CatalogAnimeRecord> = [
  "title",
  "anilistId",
  "malId",
  "kitsuId",
  "titleRomaji",
  "titleEnglish",
  "titleNative",
  "cover",
  "banner",
  "synopsis",
  "format",
  "status",
  "episodesCount",
  "year",
  "season",
  "genres",
  "trailerId",
  "title_norm",
  "search_blob",
  "score",
  "popularity",
];

/**
 * Campos exclusivos/manuais protegidos em catalog_anime_id_alias.
 */
export const PROTECTED_ID_ALIAS_FIELDS = [
  "is_dubbed",
  "created_at",
] as const;

export interface CatalogPrimaryBackupManifest {
  version: 1;
  db: "hikari-catalog";
  batchId: string;
  createdAt: string;
  dumpPath: string;
  dumpChecksum: string;
  dumpSizeBytes: number;
  evidencePath: string;
  evidenceChecksum: string;
  exclusiveExportPath: string;
  exclusiveExportChecksum: string;
  sourceRowCounts: Record<string, number>;
  exclusiveSummary: {
    totalCatalogAnimeRows: number;
    totalAnimeAliasRows: number;
    totalIdAliasRows: number;
    rowsWithCountryOfOrigin: number;
    rowsWithTrending: number;
    rowsWithHiddenFlag: number;
    rowsWithArchivedAt: number;
    rowsWithEpisodeHistory: number;
    rowsWithDuplicateOfId: number;
    rowsWithShowInRecentZero: number;
  };
  integrityVerified: boolean;
}

export interface CatalogPrimaryBackupResult {
  ok: boolean;
  batchId: string;
  outputDir: string;
  manifestPath: string;
  dumpPath: string;
  evidencePath: string;
  exclusiveExportPath: string;
  manifest: CatalogPrimaryBackupManifest;
  evidence: RestoreEvidenceDocument;
  errors: string[];
}

export interface CatalogPrimaryConflictEntry {
  kitsuId: number;
  canonicalId: string;
  reason:
    | "id_kitsu_mismatch"
    | "kitsu_id_conflict"
    | "mal_id_conflict"
    | "anilist_id_conflict"
    | "intra_kitsu_mal_id_duplicate"
    | "intra_kitsu_anilist_id_duplicate";
  conflictingId: string;
  field?: "kitsuId" | "malId" | "anilistId";
  value?: number;
}

export interface CatalogPrimaryActualDbCounts {
  catalog_anime: number;
  anime_alias: number;
  catalog_anime_id_alias: number;
  catalog_anime_fts: number;
  migrationsCount: number;
  migrations: Array<{ version: number; name: string }>;
  legacyTablesPresent: Record<string, number>;
}

export interface CatalogPrimaryImportReport {
  mode: "DRY_RUN" | "EXECUTE";
  targetDb: "hikari-catalog";
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  source: "https://kitsu.io/api/edge";
  kitsuMetaCount: number | null;
  isPartial: boolean;
  pagesFetched: number;
  animesReceivedFromKitsu: number;
  animesSkippedFromCheckpoint: number;
  inserted: number;
  updated: number;
  unchanged: number;
  titlesCount: number;
  aliasesCount: number;
  idAliasesCount: number;
  externalIds: {
    kitsuIds: number;
    malIds: number;
    anilistIds: number;
  };
  preservedHikariMetadata: {
    animesWithPreservedFields: number;
    preservedFieldCounts: Record<string, number>;
    exclusiveFieldsProtected: string[];
    manualFieldsProtected: string[];
    kitsuOwnedFields: string[];
  };
  exclusiveHikariRecordsPreserved: number;
  conflicts: CatalogPrimaryConflictEntry[];
  failedAnimes: Array<{ kitsuId: number; error: string }>;
  pendingAnimes: Array<{ kitsuId: number; canonicalId: string; reason: string }>;
  anomalies: string[];
  coverage: {
    hasMalId: number;
    hasAnilistId: number;
    hasCover: number;
    hasBanner: number;
    hasSynopsis: number;
    hasSeasonAndYear: number;
    hasGenres: number;
    hasTitleRomaji: number;
    hasTitleEnglish: number;
    hasTitleNative: number;
  };
  mutationsAttempted: number;
  mutationsExecuted: number;
  readinessBefore: {
    ready: boolean;
    currentVersion: number;
    expectedVersion: number;
    errorMessage?: string;
  } | null;
  readinessAfter: {
    ready: boolean;
    currentVersion: number;
    expectedVersion: number;
    errorMessage?: string;
  } | null;
  fts5IntegrityAfter: {
    ok: boolean;
    animeCount: number;
    ftsCount: number;
    error: string | null;
  } | null;
  actualDbCounts: CatalogPrimaryActualDbCounts | null;
  backupManifestPath: string | null;
  checkpointPath: string | null;
  stage: typeof KITSU_STAGE_1_ID;
  checkpointVersion: typeof KITSU_STAGE_1_CHECKPOINT_VERSION;
  persistedAnimeIdsCount: number;
  retriedFromCheckpoint: number;
  rateLimit: {
    concurrency: 1;
    minDelayMs: number;
    maxRetries: number;
    baseBackoffMs: number;
    recoveredFailures: number;
    unrecoveredFailures: number;
  };
  completed: boolean;
  ok: boolean;
  blockingIssues: string[];
}

export interface KitsuCatalogPrimaryImportOptions {
  dryRun?: boolean;
  confirm?: boolean;
  animeIds?: number[];
  maxPages?: number;
  batchSize?: number;
  startPageUrl?: string | null;
  initialCheckpoint?: KitsuStage1Checkpoint | null;
  checkpointPath?: string | null;
  onCheckpoint?: (checkpoint: KitsuStage1Checkpoint) => Promise<void> | void;
  onLog?: (message: string) => void;
  kitsuClient?: KitsuApiClient;
  catalogClient?: Client | null;
  backupManifest?: CatalogPrimaryBackupManifest | null;
  backupFilesVerified?: boolean;
  backupManifestPath?: string | null;
  minDelayMs?: number;
  maxRetries?: number;
  baseBackoffMs?: number;
  timeoutMs?: number;
}

const CANONICAL_KITSU_ID_RE = /^kitsu-[1-9]\d*$/;

function isValidCanonicalKitsuId(value: unknown): value is string {
  return typeof value === "string" && CANONICAL_KITSU_ID_RE.test(value);
}

function isValidCheckpointNextPageUrl(value: unknown): boolean {
  if (value === null) return true;
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes("\\") || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    return false;
  }

  // Rejeita encoding suspeito de separadores no caminho (ex.: /anime/..%2Fcharacters)
  const rawPathPart = trimmed.split(/[?#]/, 1)[0] ?? "";
  if (/%2f|%5c/i.test(rawPathPart)) {
    return false;
  }

  if (trimmed.startsWith("/")) {
    if (trimmed.startsWith("//")) return false;
    try {
      const parsed = new URL(trimmed, "https://kitsu.io");
      return (
        parsed.origin === "https://kitsu.io" &&
        parsed.pathname === "/anime" &&
        parsed.hash === ""
      );
    } catch {
      return false;
    }
  }

  try {
    const parsed = new URL(trimmed);
    return (
      parsed.protocol === "https:" &&
      parsed.origin === "https://kitsu.io" &&
      parsed.username === "" &&
      parsed.password === "" &&
      parsed.pathname === "/api/edge/anime" &&
      parsed.hash === ""
    );
  } catch {
    return false;
  }
}

export function loadStage1CheckpointFile(
  checkpointPath: string,
  opts: { forExecute: boolean },
): KitsuStage1Checkpoint {
  const absPath = resolve(checkpointPath);
  const parsed = JSON.parse(readFileSync(absPath, "utf8")) as unknown;
  const check = validateStage1Checkpoint(parsed, opts);
  if (!check.valid || !check.checkpoint) {
    throw new Error(`Checkpoint inválido para retomada: ${check.errors.join(" ")}`);
  }
  return check.checkpoint;
}

const VERIFY_PERSISTED_BATCH_SIZE = 200;

async function verifyPersistedAnimeIdsInCatalog(
  readClient: Client,
  candidateIds: string[],
): Promise<{
  verified: string[];
  unverified: Array<{ kitsuId: number; canonicalId: string; reason: string }>;
}> {
  const verified: string[] = [];
  const unverified: Array<{ kitsuId: number; canonicalId: string; reason: string }> = [];
  const uniqueIds = Array.from(new Set(candidateIds));

  for (let i = 0; i < uniqueIds.length; i += VERIFY_PERSISTED_BATCH_SIZE) {
    const chunk = uniqueIds.slice(i, i + VERIFY_PERSISTED_BATCH_SIZE);
    const parsedChunk: Array<{ canonicalId: string; kitsuId: number }> = [];
    for (const id of chunk) {
      const match = CANONICAL_KITSU_ID_RE.exec(id);
      if (!match) continue;
      const numericPart = Number(id.slice("kitsu-".length));
      if (!Number.isSafeInteger(numericPart) || numericPart <= 0) continue;
      parsedChunk.push({ canonicalId: id, kitsuId: numericPart });
    }
    if (parsedChunk.length === 0) continue;

    const placeholders = parsedChunk.map(() => "?").join(", ");
    const res = await readClient.execute({
      sql: `SELECT "id", "kitsuId" FROM "catalog_anime" WHERE "id" IN (${placeholders})`,
      args: parsedChunk.map((entry) => entry.canonicalId),
    });

    const rowMap = new Map<string, number | null>();
    for (const rawRow of res.rows) {
      const row = rowToRecord(res.columns, rawRow);
      const id = String(row.id ?? "");
      const kitsuId =
        row.kitsuId !== null && row.kitsuId !== undefined && row.kitsuId !== ""
          ? Number(row.kitsuId)
          : null;
      rowMap.set(id, kitsuId !== null && Number.isSafeInteger(kitsuId) ? kitsuId : null);
    }

    for (const entry of parsedChunk) {
      if (!rowMap.has(entry.canonicalId)) {
        unverified.push({
          kitsuId: entry.kitsuId,
          canonicalId: entry.canonicalId,
          reason: "checkpoint_id_missing_in_catalog",
        });
        continue;
      }
      const dbKitsuId = rowMap.get(entry.canonicalId);
      if (dbKitsuId !== entry.kitsuId) {
        unverified.push({
          kitsuId: entry.kitsuId,
          canonicalId: entry.canonicalId,
          reason: `checkpoint_kitsu_id_mismatch:${String(dbKitsuId)}`,
        });
        continue;
      }
      verified.push(entry.canonicalId);
    }
  }

  return { verified, unverified };
}

export function validateStage1Checkpoint(
  raw: unknown,
  opts: { forExecute: boolean },
): { valid: boolean; checkpoint: KitsuStage1Checkpoint | null; errors: string[] } {
  const errors: string[] = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { valid: false, checkpoint: null, errors: ["Checkpoint inválido: não é um objeto JSON."] };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.stage !== KITSU_STAGE_1_ID) {
    errors.push(
      `Checkpoint rejeitado: stage esperado="${KITSU_STAGE_1_ID}", encontrado="${String(obj.stage ?? "ausente")}". Checkpoints antigos não são aceitos como prova de gravação.`,
    );
  }
  if (obj.targetDb !== KITSU_STAGE_1_TARGET_DB) {
    errors.push(
      `Checkpoint rejeitado: targetDb esperado="${KITSU_STAGE_1_TARGET_DB}", encontrado="${String(obj.targetDb ?? "ausente")}".`,
    );
  }
  if (obj.version !== KITSU_STAGE_1_CHECKPOINT_VERSION) {
    errors.push(
      `Checkpoint rejeitado: versão esperada=${KITSU_STAGE_1_CHECKPOINT_VERSION}, encontrada=${String(obj.version ?? "ausente")}.`,
    );
  }
  if (obj.mode !== "DRY_RUN" && obj.mode !== "EXECUTE") {
    errors.push(`Checkpoint rejeitado: mode inválido ("${String(obj.mode ?? "ausente")}").`);
  }
  if (opts.forExecute && obj.mode === "DRY_RUN") {
    errors.push(
      "Checkpoint rejeitado em --execute: checkpoint gerado em DRY_RUN não comprova gravação real em hikari-catalog.",
    );
  }
  if (typeof obj.partial !== "boolean") {
    errors.push("Checkpoint rejeitado: campo partial ausente ou inválido.");
  }
  if (typeof obj.listPaginationIncomplete !== "boolean") {
    errors.push("Checkpoint rejeitado: campo listPaginationIncomplete ausente ou inválido.");
  }
  if (typeof obj.completed !== "boolean") {
    errors.push("Checkpoint rejeitado: campo completed ausente ou inválido.");
  }
  if (
    typeof obj.pagesCompleted !== "number" ||
    !Number.isSafeInteger(obj.pagesCompleted) ||
    obj.pagesCompleted < 0
  ) {
    errors.push("Checkpoint rejeitado: campo pagesCompleted inválido.");
  }
  if (typeof obj.startedAt !== "string" || !obj.startedAt.trim()) {
    errors.push("Checkpoint rejeitado: campo startedAt ausente ou inválido.");
  }
  if (typeof obj.updatedAt !== "string" || !obj.updatedAt.trim()) {
    errors.push("Checkpoint rejeitado: campo updatedAt ausente ou inválido.");
  }
  if (!Array.isArray(obj.persistedAnimeIds)) {
    errors.push("Checkpoint rejeitado: campo persistedAnimeIds ausente ou inválido.");
  } else if (!obj.persistedAnimeIds.every(isValidCanonicalKitsuId)) {
    errors.push("Checkpoint rejeitado: persistedAnimeIds contém ID inválido.");
  }
  if (!Array.isArray(obj.dryRunSimulatedAnimeIds)) {
    errors.push("Checkpoint rejeitado: campo dryRunSimulatedAnimeIds ausente ou inválido.");
  } else if (!obj.dryRunSimulatedAnimeIds.every(isValidCanonicalKitsuId)) {
    errors.push("Checkpoint rejeitado: dryRunSimulatedAnimeIds contém ID inválido.");
  }
  // Bloqueia checkpoint adulterado/convertido de DRY_RUN para EXECUTE
  if (
    obj.mode === "EXECUTE" &&
    Array.isArray(obj.dryRunSimulatedAnimeIds) &&
    obj.dryRunSimulatedAnimeIds.length > 0
  ) {
    errors.push(
      "Checkpoint rejeitado: checkpoint EXECUTE não pode conter dryRunSimulatedAnimeIds (possível conversão indevida de DRY_RUN).",
    );
  }
  if (
    obj.mode === "DRY_RUN" &&
    Array.isArray(obj.persistedAnimeIds) &&
    obj.persistedAnimeIds.length > 0
  ) {
    errors.push(
      "Checkpoint rejeitado: checkpoint DRY_RUN não pode conter persistedAnimeIds.",
    );
  }
  if (!Array.isArray(obj.failedAnimes)) {
    errors.push("Checkpoint rejeitado: campo failedAnimes ausente ou inválido.");
  } else {
    for (const item of obj.failedAnimes) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        errors.push("Checkpoint rejeitado: entrada inválida em failedAnimes.");
        break;
      }
      const f = item as Record<string, unknown>;
      if (
        typeof f.kitsuId !== "number" ||
        !Number.isSafeInteger(f.kitsuId) ||
        f.kitsuId <= 0 ||
        f.canonicalId !== `kitsu-${f.kitsuId}` ||
        typeof f.error !== "string"
      ) {
        errors.push("Checkpoint rejeitado: entrada malformada em failedAnimes.");
        break;
      }
    }
  }
  if (!Array.isArray(obj.pendingAnimes)) {
    errors.push("Checkpoint rejeitado: campo pendingAnimes ausente ou inválido.");
  } else {
    for (const item of obj.pendingAnimes) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        errors.push("Checkpoint rejeitado: entrada inválida em pendingAnimes.");
        break;
      }
      const p = item as Record<string, unknown>;
      if (
        typeof p.kitsuId !== "number" ||
        !Number.isSafeInteger(p.kitsuId) ||
        p.kitsuId <= 0 ||
        p.canonicalId !== `kitsu-${p.kitsuId}` ||
        typeof p.reason !== "string"
      ) {
        errors.push("Checkpoint rejeitado: entrada malformada em pendingAnimes.");
        break;
      }
    }
  }
  if (!Array.isArray(obj.conflicts)) {
    errors.push("Checkpoint rejeitado: campo conflicts ausente ou inválido.");
  } else {
    for (const item of obj.conflicts) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        errors.push("Checkpoint rejeitado: entrada inválida em conflicts.");
        break;
      }
      const c = item as Record<string, unknown>;
      if (
        typeof c.kitsuId !== "number" ||
        !Number.isSafeInteger(c.kitsuId) ||
        c.kitsuId <= 0 ||
        c.canonicalId !== `kitsu-${c.kitsuId}` ||
        typeof c.reason !== "string" ||
        typeof c.conflictingId !== "string"
      ) {
        errors.push("Checkpoint rejeitado: entrada malformada em conflicts.");
        break;
      }
    }
  }
  if (!isValidCheckpointNextPageUrl(obj.nextPageUrl)) {
    errors.push("Checkpoint rejeitado: nextPageUrl deve ser null ou URL válida de /anime no Kitsu.");
  }
  if (
    obj.completed === true &&
    (obj.partial === true ||
      obj.listPaginationIncomplete === true ||
      obj.nextPageUrl !== null ||
      (Array.isArray(obj.failedAnimes) && obj.failedAnimes.length > 0) ||
      (Array.isArray(obj.pendingAnimes) && obj.pendingAnimes.length > 0))
  ) {
    errors.push("Checkpoint rejeitado: estado completed=true inconsistente com pendências/falhas/paginação aberta.");
  }
  if (errors.length > 0) {
    return { valid: false, checkpoint: null, errors };
  }
  return {
    valid: true,
    checkpoint: obj as unknown as KitsuStage1Checkpoint,
    errors: [],
  };
}

export async function runStage1Preflight(options: {
  catalogClient?: Client | null;
  kitsuClient?: KitsuApiClient;
  envOverride?: Record<string, string | undefined>;
  minDelayMs?: number;
  maxRetries?: number;
  baseBackoffMs?: number;
  timeoutMs?: number;
} = {}): Promise<Stage1PreflightReport> {
  const checkedAt = new Date().toISOString();
  const cfg = readTursoCatalogPrimaryConfig(options.envOverride);
  const blockingIssues: string[] = [];

  if (!cfg.configured && !options.catalogClient) {
    blockingIssues.push(`credentials_missing:${cfg.reason}`);
  }

  let readiness: Stage1PreflightReport["readiness"] = null;
  let actualDbCounts: CatalogPrimaryActualDbCounts | null = null;
  if (options.catalogClient) {
    const readClient = createReadOnlyClientProxy(options.catalogClient);
    const r = await verifyTursoCatalogPrimaryReadiness({
      clientOverride: readClient,
      searchModeOverride: "fts5_hybrid",
      bypassCache: true,
    });
    readiness = {
      ready: r.ready,
      currentVersion: r.currentVersion,
      expectedVersion: r.expectedVersion,
      ...(r.errorMessage ? { errorMessage: r.errorMessage } : {}),
    };
    if (!r.ready) {
      blockingIssues.push(`readiness_not_ready:${r.errorMessage ?? "unknown"}`);
    }
    try {
      actualDbCounts = await readActualCatalogPrimaryCounts(readClient);
    } catch (error) {
      blockingIssues.push(`count_query_failed:${sanitizeKitsuErrorMessage(error)}`);
    }
  }

  const kitsu =
    options.kitsuClient ??
    new KitsuApiClient({
      minDelayMs: options.minDelayMs ?? STAGE1_DEFAULT_MIN_DELAY_MS,
      maxRetries: options.maxRetries ?? STAGE1_DEFAULT_MAX_RETRIES,
      baseBackoffMs: options.baseBackoffMs ?? STAGE1_DEFAULT_BASE_BACKOFF_MS,
      timeoutMs: options.timeoutMs ?? STAGE1_DEFAULT_TIMEOUT_MS,
    });

  let kitsuReachable = false;
  let kitsuMetaCount: number | null = null;
  let kitsuError: string | null = null;
  try {
    const sample = await kitsu.fetchAnimePage(STAGE1_PREFLIGHT_SAMPLE_PATH);
    kitsuReachable = true;
    kitsuMetaCount = sample.totalCount;
    if (!Array.isArray(sample.items)) {
      blockingIssues.push("kitsu_sample_invalid");
    }
  } catch (error) {
    kitsuError = sanitizeKitsuErrorMessage(error);
    blockingIssues.push(`kitsu_unreachable:${kitsuError}`);
  }

  const estimatedPagesAtLimit20 =
    kitsuMetaCount !== null && kitsuMetaCount >= 0
      ? Math.ceil(kitsuMetaCount / 20)
      : null;

  return {
    stage: KITSU_STAGE_1_ID,
    targetDb: KITSU_STAGE_1_TARGET_DB,
    checkedAt,
    fullCatalogCollected: false,
    mutationsExecuted: 0,
    credentialsConfigured: cfg.configured || Boolean(options.catalogClient),
    credentialsReason: options.catalogClient ? "client_override" : cfg.reason,
    kitsuReachable,
    kitsuMetaCount,
    estimatedPagesAtLimit20,
    kitsuSampleUrl: STAGE1_PREFLIGHT_SAMPLE_PATH,
    kitsuError,
    readiness,
    actualDbCounts,
    ok: blockingIssues.length === 0,
    blockingIssues,
  };
}

function validateCliArgs(args: string[]): void {
  for (const arg of args) {
    if (ALLOWED_FLAGS.has(arg)) continue;
    if (ALLOWED_VALUE_PREFIXES.some((prefix) => arg.startsWith(prefix))) continue;
    throw new Error(`Parâmetro inválido ou não suportado: "${arg}".`);
  }
}

function parseArgValue(args: string[], prefix: string): string | undefined {
  const hit = args.find((arg) => arg.startsWith(`${prefix}=`));
  if (hit === undefined) return undefined;
  const val = hit.slice(prefix.length + 1).trim();
  if (!val) {
    throw new Error(`Parâmetro "${prefix}=" não pode ser vazio.`);
  }
  return val;
}

function toHttpLibsqlUrl(url: string): string {
  return url.startsWith("libsql://") ? `https://${url.slice("libsql://".length)}` : url;
}

function redactHost(url: string): string {
  try {
    return new URL(toHttpLibsqlUrl(url)).hostname;
  } catch {
    return "invalid-url";
  }
}

function isNonEmptyText(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

function hasNonEmptyGenres(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return trimmed !== "" && trimmed !== "[]";
}

function assertSafeIdentifier(name: string): string {
  if (!/^[a-zA-Z0-9_]+$/.test(name)) {
    throw new Error(`Identificador SQL inválido: "${name}"`);
  }
  return `"${name}"`;
}

function rowToRecord(columns: string[], row: unknown): Record<string, unknown> {
  const rec = row as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (let i = 0; i < columns.length; i += 1) {
    const col = columns[i]!;
    out[col] = Object.prototype.hasOwnProperty.call(rec, col)
      ? rec[col]
      : (row as unknown[])[i];
  }
  return out;
}

const BACKUP_READ_MAX_ATTEMPTS = 4;
const BACKUP_READ_BASE_BACKOFF_MS = 500;
const BACKUP_SNAPSHOT_PAGE_SIZE = 500;

function isTransientBackupReadError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /fetch failed|failed to fetch|ECONNRESET|ECONNREFUSED|ETIMEDOUT|UND_ERR|socket|network error/i.test(message);
}

async function executeBackupReadWithRetry(
  client: Client,
  statement: InStatement,
  label: string,
): Promise<Awaited<ReturnType<Client["execute"]>>> {
  for (let attempt = 1; attempt <= BACKUP_READ_MAX_ATTEMPTS; attempt += 1) {
    try {
      return await client.execute(statement);
    } catch (error) {
      if (!isTransientBackupReadError(error) || attempt === BACKUP_READ_MAX_ATTEMPTS) {
        throw new Error(
          `Leitura do backup falhou (${label}, tentativa ${attempt}/${BACKUP_READ_MAX_ATTEMPTS}): ${sanitizeKitsuErrorMessage(error)}`,
          { cause: error },
        );
      }
      try {
        await client.reconnect();
      } catch {
        // A próxima tentativa também pode recuperar uma conexão transitória.
      }
      await new Promise((resolveDelay) =>
        setTimeout(resolveDelay, BACKUP_READ_BASE_BACKOFF_MS * 2 ** (attempt - 1)),
      );
    }
  }
  throw new Error(`Leitura do backup falhou (${label}): limite de tentativas excedido.`);
}

async function listTableColumns(client: Client, tableName: string): Promise<Set<string>> {
  const res = await executeBackupReadWithRetry(
    client,
    `PRAGMA table_info(${assertSafeIdentifier(tableName)})`,
    `PRAGMA table_info(${tableName})`,
  );
  const cols = new Set<string>();
  for (const row of res.rows) {
    const r = row as Record<string, unknown>;
    const name = String(r.name ?? "");
    if (name) cols.add(name);
  }
  return cols;
}

async function exportTableRowsInChunks(
  client: Client,
  tableName: string,
  columns: string[],
): Promise<Record<string, unknown>[]> {
  if (columns.length === 0) return [];
  const safeTable = assertSafeIdentifier(tableName);
  const safeColumns = columns.map(assertSafeIdentifier).join(", ");
  const countResult = await executeBackupReadWithRetry(
    client,
    `SELECT COUNT(*) AS cnt FROM ${safeTable}`,
    `contagem de ${tableName}`,
  );
  const total = Number((countResult.rows[0] as Record<string, unknown> | undefined)?.cnt ?? 0);
  if (!Number.isSafeInteger(total) || total < 0) {
    throw new Error(`Contagem inválida durante snapshot de ${tableName}: ${String(total)}.`);
  }

  const rows: Record<string, unknown>[] = [];
  for (let offset = 0; offset < total; offset += BACKUP_SNAPSHOT_PAGE_SIZE) {
    const result = await executeBackupReadWithRetry(
      client,
      {
        sql: `SELECT ${safeColumns} FROM ${safeTable} ORDER BY rowid LIMIT ? OFFSET ?`,
        args: [BACKUP_SNAPSHOT_PAGE_SIZE, offset],
      },
      `snapshot de ${tableName} offset=${offset}`,
    );
    rows.push(...result.rows.map((row) => rowToRecord(columns, row)));
  }
  if (rows.length !== total) {
    throw new Error(
      `Snapshot incompleto de ${tableName}: esperadas ${total} linhas, recebidas ${rows.length}.`,
    );
  }
  return rows;
}

export async function readActualCatalogPrimaryCounts(
  client: Client,
): Promise<CatalogPrimaryActualDbCounts> {
  const tablesRes = await client.execute(
    `SELECT "name" FROM "sqlite_master" WHERE "type" = 'table' AND "name" NOT LIKE 'sqlite_%' ORDER BY "name" ASC`,
  );
  const tableSet = new Set(
    tablesRes.rows.map((r) => String((r as Record<string, unknown>).name ?? "")).filter(Boolean),
  );

  const countTable = async (tableName: string): Promise<number> => {
    if (!tableSet.has(tableName)) return 0;
    const res = await client.execute(`SELECT COUNT(*) AS cnt FROM ${assertSafeIdentifier(tableName)}`);
    return Number((res.rows[0] as Record<string, unknown> | undefined)?.cnt ?? 0);
  };

  const migrations: Array<{ version: number; name: string }> = [];
  if (tableSet.has("_turso_migrations")) {
    const mRes = await client.execute(
      `SELECT "version", "name" FROM "_turso_migrations" ORDER BY "version" ASC`,
    );
    for (const row of mRes.rows) {
      const r = row as Record<string, unknown>;
      migrations.push({
        version: Number(r.version),
        name: String(r.name ?? ""),
      });
    }
  }

  const legacyTablesPresent: Record<string, number> = {};
  for (const legacyTable of [
    "catalog_season",
    "catalog_episode",
    "episode_sources",
    ...TURSO_CATALOG_PRIMARY_ENTITY_TABLES,
  ]) {
    if (tableSet.has(legacyTable)) {
      legacyTablesPresent[legacyTable] = await countTable(legacyTable);
    }
  }

  return {
    catalog_anime: await countTable("catalog_anime"),
    anime_alias: await countTable("anime_alias"),
    catalog_anime_id_alias: await countTable("catalog_anime_id_alias"),
    catalog_anime_fts: await countTable("catalog_anime_fts"),
    migrationsCount: migrations.length,
    migrations,
    legacyTablesPresent,
  };
}

export async function createCatalogPrimaryBackupAndExport(
  rawClient: Client,
  options: {
    outputDir?: string;
    batchId?: string;
    onLog?: (message: string) => void;
  } = {},
): Promise<CatalogPrimaryBackupResult> {
  const client = createReadOnlyClientProxy(rawClient);
  const log = options.onLog ?? (() => {});
  const createdAt = new Date().toISOString();
  const batchId =
    options.batchId?.trim() ||
    `hikari-catalog-${createdAt.replace(/[:.]/g, "-")}`;
  const outputDir = resolve(options.outputDir ?? "./backups/hikari-catalog");
  const batchDir = join(outputDir, batchId);
  mkdirSync(batchDir, { recursive: true });

  const dumpPath = join(batchDir, "hikari-catalog.sql");
  const evidencePath = join(batchDir, "hikari-catalog.restore-evidence.json");
  const exclusiveExportPath = join(batchDir, "hikari-catalog.exclusive-data.json");
  const manifestPath = join(batchDir, "manifest.json");

  log(`[hikari-catalog:backup] gerando dump lógico somente leitura...`);
  const dump = await exportDatabaseLogicalDump("hikari-catalog", rawClient);
  writeFileSync(dumpPath, dump.sql, "utf8");

  log(`[hikari-catalog:backup] validando restore isolado em SQLite temporário...`);
  const evidence = await restoreAndVerifyDumpInIsolation({
    dbName: "hikari-catalog",
    dumpSql: dump.sql,
    dumpLocation: dumpPath,
    dumpChecksum: dump.sha256,
    sourceRowCounts: dump.sourceRowCounts,
    sourceTables: dump.tables,
  });
  const evidenceJson = JSON.stringify(evidence, null, 2);
  writeFileSync(evidencePath, evidenceJson, "utf8");
  const evidenceChecksum = sha256String(evidenceJson);

  // Exportação dedicada de registros e campos exclusivos do Hikari
  log(`[hikari-catalog:backup] exportando snapshot dos dados exclusivos do Hikari...`);
  const animeCols = Array.from(await listTableColumns(client, "catalog_anime"));
  const catalogAnimeRows = await exportTableRowsInChunks(client, "catalog_anime", animeCols);

  const aliasCols = Array.from(await listTableColumns(client, "anime_alias"));
  const animeAliasRows = await exportTableRowsInChunks(client, "anime_alias", aliasCols);

  const idAliasCols = Array.from(await listTableColumns(client, "catalog_anime_id_alias"));
  const idAliasRows = await exportTableRowsInChunks(client, "catalog_anime_id_alias", idAliasCols);

  const exclusiveSummary = {
    totalCatalogAnimeRows: catalogAnimeRows.length,
    totalAnimeAliasRows: animeAliasRows.length,
    totalIdAliasRows: idAliasRows.length,
    rowsWithCountryOfOrigin: catalogAnimeRows.filter((r) => isNonEmptyText(r.country_of_origin)).length,
    rowsWithTrending: catalogAnimeRows.filter((r) => r.trending !== null && r.trending !== undefined).length,
    rowsWithHiddenFlag: catalogAnimeRows.filter((r) => Number(r.hidden) === 1).length,
    rowsWithArchivedAt: catalogAnimeRows.filter((r) => isNonEmptyText(r.archived_at)).length,
    rowsWithEpisodeHistory: catalogAnimeRows.filter((r) => hasNonEmptyGenres(r.episode_history)).length,
    rowsWithDuplicateOfId: catalogAnimeRows.filter((r) => isNonEmptyText(r.duplicate_of_id)).length,
    rowsWithShowInRecentZero: catalogAnimeRows.filter(
      (r) => Object.prototype.hasOwnProperty.call(r, "show_in_recent") && Number(r.show_in_recent) === 0,
    ).length,
  };

  const exclusiveDoc = {
    version: 1,
    db: "hikari-catalog",
    batchId,
    exportedAt: createdAt,
    exclusiveFieldsTracked: [...EXCLUSIVE_HIKARI_FIELDS, ...PROTECTED_MANUAL_FIELDS],
    summary: exclusiveSummary,
    catalog_anime: catalogAnimeRows,
    anime_alias: animeAliasRows,
    catalog_anime_id_alias: idAliasRows,
  };
  const exclusiveJson = JSON.stringify(exclusiveDoc, null, 2);
  writeFileSync(exclusiveExportPath, exclusiveJson, "utf8");
  const exclusiveExportChecksum = sha256String(exclusiveJson);

  const manifest: CatalogPrimaryBackupManifest = {
    version: 1,
    db: "hikari-catalog",
    batchId,
    createdAt,
    dumpPath,
    dumpChecksum: dump.sha256,
    dumpSizeBytes: dump.sizeBytes,
    evidencePath,
    evidenceChecksum,
    exclusiveExportPath,
    exclusiveExportChecksum,
    sourceRowCounts: dump.sourceRowCounts,
    exclusiveSummary,
    integrityVerified: evidence.integrityVerified,
  };
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf8");

  return {
    ok: evidence.integrityVerified,
    batchId,
    outputDir: batchDir,
    manifestPath,
    dumpPath,
    evidencePath,
    exclusiveExportPath,
    manifest,
    evidence,
    errors: [...evidence.errors],
  };
}

export async function verifySingleDbBackupManifest(
  manifestPath: string,
): Promise<{
  valid: boolean;
  manifest: CatalogPrimaryBackupManifest | null;
  errors: string[];
}> {
  const absManifest = resolve(manifestPath);
  const errors: string[] = [];
  if (!existsSync(absManifest)) {
    return {
      valid: false,
      manifest: null,
      errors: [`Manifesto de backup não encontrado: ${absManifest}`],
    };
  }

  let manifest: CatalogPrimaryBackupManifest;
  try {
    manifest = JSON.parse(readFileSync(absManifest, "utf8")) as CatalogPrimaryBackupManifest;
  } catch (error) {
    return {
      valid: false,
      manifest: null,
      errors: [`Manifesto inválido: ${sanitizeKitsuErrorMessage(error)}`],
    };
  }

  if (manifest.version !== 1 || manifest.db !== "hikari-catalog") {
    errors.push(`Manifesto não pertence exclusivamente a hikari-catalog (db=${String(manifest.db)}).`);
  }
  if (!manifest.integrityVerified) {
    errors.push("Evidência de integridade do backup não está marcada como verificada.");
  }

  const checkFileHash = async (filePath: string, expectedHash: string, label: string) => {
    if (!filePath || !existsSync(filePath)) {
      errors.push(`Arquivo de ${label} ausente: ${String(filePath)}`);
      return false;
    }
    const stat = statSync(filePath);
    if (!stat.isFile() || stat.size === 0) {
      errors.push(`Arquivo de ${label} vazio ou inválido: ${filePath}`);
      return false;
    }
    const actual = await sha256File(filePath);
    if (actual.toLowerCase() !== String(expectedHash ?? "").trim().toLowerCase()) {
      errors.push(`SHA-256 divergente em ${label}: esperado=${expectedHash}, calculado=${actual}`);
      return false;
    }
    return true;
  };

  await checkFileHash(manifest.dumpPath, manifest.dumpChecksum, "dump SQL");
  const evidenceOk = await checkFileHash(
    manifest.evidencePath,
    manifest.evidenceChecksum,
    "evidência de restore",
  );
  await checkFileHash(
    manifest.exclusiveExportPath,
    manifest.exclusiveExportChecksum,
    "exportação de dados exclusivos Hikari",
  );

  if (evidenceOk) {
    try {
      const ev = JSON.parse(readFileSync(manifest.evidencePath, "utf8")) as RestoreEvidenceDocument;
      if (!ev.integrityVerified || ev.db !== "hikari-catalog" || ev.dumpChecksum !== manifest.dumpChecksum) {
        errors.push("Evidência de restore não confirma integridade do dump de hikari-catalog.");
      }
    } catch {
      errors.push("Não foi possível ler JSON da evidência de restore.");
    }
  }

  return {
    valid: errors.length === 0,
    manifest,
    errors,
  };
}

export function buildCatalogUpsertStatements(
  bundle: ReturnType<typeof mapKitsuAnimeBundle>,
  nowIso: string,
): InStatement[] {
  const a = bundle.anime;
  const statements: InStatement[] = [
    {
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
        "title" = COALESCE(NULLIF(trim(excluded."title"), ''), "catalog_anime"."title"),
        "anilistId" = COALESCE(excluded."anilistId", "catalog_anime"."anilistId"),
        "malId" = COALESCE(excluded."malId", "catalog_anime"."malId"),
        "kitsuId" = COALESCE(excluded."kitsuId", "catalog_anime"."kitsuId"),
        "titleRomaji" = COALESCE(NULLIF(trim(excluded."titleRomaji"), ''), "catalog_anime"."titleRomaji"),
        "titleEnglish" = COALESCE(NULLIF(trim(excluded."titleEnglish"), ''), "catalog_anime"."titleEnglish"),
        "titleNative" = COALESCE(NULLIF(trim(excluded."titleNative"), ''), "catalog_anime"."titleNative"),
        "cover" = COALESCE(NULLIF(trim(excluded."cover"), ''), "catalog_anime"."cover"),
        "banner" = COALESCE(NULLIF(trim(excluded."banner"), ''), "catalog_anime"."banner"),
        "synopsis" = COALESCE(NULLIF(trim(excluded."synopsis"), ''), "catalog_anime"."synopsis"),
        "format" = COALESCE(NULLIF(trim(excluded."format"), ''), "catalog_anime"."format"),
        "status" = COALESCE(NULLIF(trim(excluded."status"), ''), "catalog_anime"."status"),
        "episodesCount" = COALESCE(excluded."episodesCount", "catalog_anime"."episodesCount"),
        "year" = COALESCE(excluded."year", "catalog_anime"."year"),
        "season" = COALESCE(NULLIF(trim(excluded."season"), ''), "catalog_anime"."season"),
        "genres" = CASE
          WHEN excluded."genres" IS NOT NULL AND trim(excluded."genres") NOT IN ('', '[]') THEN excluded."genres"
          ELSE "catalog_anime"."genres"
        END,
        "trailerId" = COALESCE(NULLIF(trim(excluded."trailerId"), ''), "catalog_anime"."trailerId"),
        "title_norm" = COALESCE(NULLIF(trim(excluded."title_norm"), ''), "catalog_anime"."title_norm"),
        "search_blob" = COALESCE(NULLIF(trim(excluded."search_blob"), ''), "catalog_anime"."search_blob"),
        "score" = COALESCE(excluded."score", "catalog_anime"."score"),
        "popularity" = COALESCE(excluded."popularity", "catalog_anime"."popularity"),
        "updatedAt" = excluded."updatedAt"
      WHERE (
        (NULLIF(trim(excluded."title"), '') IS NOT NULL AND COALESCE(trim("catalog_anime"."title"), '') != trim(excluded."title"))
        OR (excluded."anilistId" IS NOT NULL AND "catalog_anime"."anilistId" IS NOT excluded."anilistId")
        OR (excluded."malId" IS NOT NULL AND "catalog_anime"."malId" IS NOT excluded."malId")
        OR (excluded."kitsuId" IS NOT NULL AND "catalog_anime"."kitsuId" IS NOT excluded."kitsuId")
        OR (NULLIF(trim(excluded."titleRomaji"), '') IS NOT NULL AND COALESCE(trim("catalog_anime"."titleRomaji"), '') != trim(excluded."titleRomaji"))
        OR (NULLIF(trim(excluded."titleEnglish"), '') IS NOT NULL AND COALESCE(trim("catalog_anime"."titleEnglish"), '') != trim(excluded."titleEnglish"))
        OR (NULLIF(trim(excluded."titleNative"), '') IS NOT NULL AND COALESCE(trim("catalog_anime"."titleNative"), '') != trim(excluded."titleNative"))
        OR (NULLIF(trim(excluded."cover"), '') IS NOT NULL AND COALESCE(trim("catalog_anime"."cover"), '') != trim(excluded."cover"))
        OR (NULLIF(trim(excluded."banner"), '') IS NOT NULL AND COALESCE(trim("catalog_anime"."banner"), '') != trim(excluded."banner"))
        OR (NULLIF(trim(excluded."synopsis"), '') IS NOT NULL AND COALESCE(trim("catalog_anime"."synopsis"), '') != trim(excluded."synopsis"))
        OR (NULLIF(trim(excluded."format"), '') IS NOT NULL AND COALESCE(trim("catalog_anime"."format"), '') != trim(excluded."format"))
        OR (NULLIF(trim(excluded."status"), '') IS NOT NULL AND COALESCE(trim("catalog_anime"."status"), '') != trim(excluded."status"))
        OR (excluded."episodesCount" IS NOT NULL AND "catalog_anime"."episodesCount" IS NOT excluded."episodesCount")
        OR (excluded."year" IS NOT NULL AND "catalog_anime"."year" IS NOT excluded."year")
        OR (NULLIF(trim(excluded."season"), '') IS NOT NULL AND COALESCE(trim("catalog_anime"."season"), '') != trim(excluded."season"))
        OR (excluded."genres" IS NOT NULL AND trim(excluded."genres") NOT IN ('', '[]') AND COALESCE(trim("catalog_anime"."genres"), '') != trim(excluded."genres"))
        OR (NULLIF(trim(excluded."trailerId"), '') IS NOT NULL AND COALESCE(trim("catalog_anime"."trailerId"), '') != trim(excluded."trailerId"))
        OR (NULLIF(trim(excluded."title_norm"), '') IS NOT NULL AND COALESCE(trim("catalog_anime"."title_norm"), '') != trim(excluded."title_norm"))
        OR (NULLIF(trim(excluded."search_blob"), '') IS NOT NULL AND COALESCE(trim("catalog_anime"."search_blob"), '') != trim(excluded."search_blob"))
        OR (excluded."score" IS NOT NULL AND "catalog_anime"."score" IS NOT excluded."score")
        OR (excluded."popularity" IS NOT NULL AND "catalog_anime"."popularity" IS NOT excluded."popularity")
      )`,
      args: [
        a.id,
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
    },
  ];

  for (const alias of bundle.aliases) {
    statements.push({
      sql: `INSERT INTO "anime_alias" ("anime_id", "alias", "alias_norm")
        VALUES (?, ?, ?)
        ON CONFLICT("anime_id", "alias_norm") DO UPDATE SET
          "alias" = COALESCE(NULLIF(trim(excluded."alias"), ''), "anime_alias"."alias")
        WHERE NULLIF(trim(excluded."alias"), '') IS NOT NULL
          AND COALESCE(trim("anime_alias"."alias"), '') != trim(excluded."alias")`,
      args: [alias.anime_id, alias.alias, alias.alias_norm],
    });
  }

  for (const idAlias of bundle.idAliases) {
    statements.push({
      sql: `INSERT INTO "catalog_anime_id_alias" (
        "old_id", "current_id", "anilist_id", "mal_id", "kitsu_id",
        "title_norm", "format", "year", "is_dubbed", "created_at", "updated_at"
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT("old_id") DO UPDATE SET
        "current_id" = COALESCE(NULLIF(trim(excluded."current_id"), ''), "catalog_anime_id_alias"."current_id"),
        "anilist_id" = COALESCE(excluded."anilist_id", "catalog_anime_id_alias"."anilist_id"),
        "mal_id" = COALESCE(excluded."mal_id", "catalog_anime_id_alias"."mal_id"),
        "kitsu_id" = COALESCE(excluded."kitsu_id", "catalog_anime_id_alias"."kitsu_id"),
        "title_norm" = COALESCE(NULLIF(trim(excluded."title_norm"), ''), "catalog_anime_id_alias"."title_norm"),
        "format" = COALESCE(NULLIF(trim(excluded."format"), ''), "catalog_anime_id_alias"."format"),
        "year" = COALESCE(excluded."year", "catalog_anime_id_alias"."year"),
        "updated_at" = excluded."updated_at"
      WHERE (
        (NULLIF(trim(excluded."current_id"), '') IS NOT NULL AND COALESCE(trim("catalog_anime_id_alias"."current_id"), '') != trim(excluded."current_id"))
        OR (excluded."anilist_id" IS NOT NULL AND "catalog_anime_id_alias"."anilist_id" IS NOT excluded."anilist_id")
        OR (excluded."mal_id" IS NOT NULL AND "catalog_anime_id_alias"."mal_id" IS NOT excluded."mal_id")
        OR (excluded."kitsu_id" IS NOT NULL AND "catalog_anime_id_alias"."kitsu_id" IS NOT excluded."kitsu_id")
        OR (NULLIF(trim(excluded."title_norm"), '') IS NOT NULL AND COALESCE(trim("catalog_anime_id_alias"."title_norm"), '') != trim(excluded."title_norm"))
        OR (NULLIF(trim(excluded."format"), '') IS NOT NULL AND COALESCE(trim("catalog_anime_id_alias"."format"), '') != trim(excluded."format"))
        OR (excluded."year" IS NOT NULL AND "catalog_anime_id_alias"."year" IS NOT excluded."year")
      )`,
      args: [
        idAlias.old_id,
        idAlias.current_id,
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

  return statements;
}

/**
 * Classifica o merge exatamente com a mesma semântica do SQL em buildCatalogUpsertStatements():
 * - Campo de propriedade do Kitsu com valor não vazio/nulo diferente do atual -> será ATUALIZADO (willUpdate = true).
 * - Campo de propriedade do Kitsu ausente no Kitsu quando já preenchido no banco -> PRESERVADO.
 * - Campo exclusivo do Hikari ou manual protegido -> sempre PRESERVADO.
 */
export function inspectMergeAgainstExistingRow(
  existing: Record<string, unknown>,
  incoming: CatalogAnimeRecord,
): { willUpdate: boolean; updatedFields: string[]; preservedFields: string[] } {
  const updatedFields: string[] = [];
  const preservedFields: string[] = [];

  const incomingValues: Record<string, unknown> = {
    title: incoming.title,
    anilistId: incoming.anilistId,
    malId: incoming.malId,
    kitsuId: incoming.kitsuId,
    titleRomaji: incoming.titleRomaji,
    titleEnglish: incoming.titleEnglish,
    titleNative: incoming.titleNative,
    cover: incoming.cover,
    banner: incoming.banner,
    synopsis: incoming.synopsis,
    format: incoming.format,
    status: incoming.status,
    episodesCount: incoming.episodesCount,
    year: incoming.year,
    season: incoming.season,
    genres: JSON.stringify(incoming.genres),
    trailerId: incoming.trailerId,
    title_norm: incoming.title_norm,
    search_blob: incoming.search_blob,
    score: incoming.score,
    popularity: incoming.popularity,
  };

  for (const field of KITSU_OWNED_CATALOG_FIELDS) {
    const existingVal = existing[field];
    const incomingVal = incomingValues[field];

    if (field === "genres") {
      const hasExisting = hasNonEmptyGenres(existingVal);
      const hasIncoming = hasNonEmptyGenres(incomingVal);
      if (hasIncoming) {
        const existingNorm = typeof existingVal === "string" ? existingVal.trim() : "";
        const incomingNorm = String(incomingVal).trim();
        if (existingNorm !== incomingNorm) {
          updatedFields.push(field);
        }
      } else if (hasExisting) {
        preservedFields.push(field);
      }
      continue;
    }

    const isNumericField =
      field === "anilistId" ||
      field === "malId" ||
      field === "kitsuId" ||
      field === "episodesCount" ||
      field === "year" ||
      field === "score" ||
      field === "popularity";

    if (isNumericField) {
      const hasExisting = existingVal !== null && existingVal !== undefined && existingVal !== "";
      const hasIncoming = incomingVal !== null && incomingVal !== undefined && incomingVal !== "";
      if (hasIncoming) {
        if (!hasExisting || Number(existingVal) !== Number(incomingVal)) {
          updatedFields.push(field);
        }
      } else if (hasExisting) {
        preservedFields.push(field);
      }
    } else {
      const hasExisting = isNonEmptyText(existingVal);
      const hasIncoming = isNonEmptyText(incomingVal);
      if (hasIncoming) {
        const existingNorm = typeof existingVal === "string" ? existingVal.trim() : "";
        const incomingNorm = String(incomingVal).trim();
        if (existingNorm !== incomingNorm) {
          updatedFields.push(field);
        }
      } else if (hasExisting) {
        preservedFields.push(field);
      }
    }
  }

  for (const exclField of EXCLUSIVE_HIKARI_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(existing, exclField)) continue;
    const val = existing[exclField];
    if (exclField === "show_in_recent" && Number(val) === 0) preservedFields.push(exclField);
    else if (exclField === "episode_history" && hasNonEmptyGenres(val)) preservedFields.push(exclField);
    else if (exclField === "trending" && val !== null && val !== undefined) preservedFields.push(exclField);
    else if (exclField !== "show_in_recent" && exclField !== "episode_history" && exclField !== "trending" && isNonEmptyText(val)) {
      preservedFields.push(exclField);
    }
  }

  for (const manualField of PROTECTED_MANUAL_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(existing, manualField)) continue;
    const val = existing[manualField];
    if (manualField === "hidden" && val !== null && val !== undefined) preservedFields.push(manualField);
    else if (manualField !== "hidden" && isNonEmptyText(val)) preservedFields.push(manualField);
  }

  return { willUpdate: updatedFields.length > 0, updatedFields, preservedFields };
}

export async function runKitsuCatalogPrimaryImport(
  options: KitsuCatalogPrimaryImportOptions = {},
): Promise<CatalogPrimaryImportReport> {
  const dryRun = options.dryRun !== false;
  const confirm = options.confirm === true;

  if (!dryRun && !confirm) {
    throw new Error(
      "Importação real bloqueada: use --execute --confirm (o padrão é sempre --dry-run).",
    );
  }

  if (options.maxPages !== undefined) {
    if (!Number.isSafeInteger(options.maxPages) || options.maxPages <= 0) {
      throw new Error(`Parâmetro maxPages inválido: ${String(options.maxPages)}.`);
    }
  }
  if (options.animeIds !== undefined) {
    if (options.animeIds.length === 0) {
      throw new Error("Parâmetro animeIds inválido: lista vazia.");
    }
    for (const id of options.animeIds) {
      if (!Number.isSafeInteger(id) || id <= 0) {
        throw new Error(`ID Kitsu inválido: "${String(id)}".`);
      }
    }
  }

  const partialFlags: string[] = [];
  if (options.maxPages !== undefined) partialFlags.push(`maxPages=${options.maxPages}`);
  if (options.animeIds !== undefined) partialFlags.push("animeIds");
  const isPartial = partialFlags.length > 0;

  if (!dryRun && isPartial) {
    throw new Error(
      `Importação real bloqueada: carga completa exige catálogo inteiro do Kitsu. Flags parciais bloqueadas em --execute: ${partialFlags.join(", ")}.`,
    );
  }
  if (!dryRun && options.initialCheckpoint) {
    const check = validateStage1Checkpoint(options.initialCheckpoint, { forExecute: true });
    if (!check.valid) {
      throw new Error(`Retomada bloqueada em --execute: ${check.errors.join(" ")}`);
    }
  } else if (options.initialCheckpoint) {
    const check = validateStage1Checkpoint(options.initialCheckpoint, { forExecute: false });
    if (!check.valid) {
      throw new Error(`Retomada bloqueada: ${check.errors.join(" ")}`);
    }
  }

  const rawClient = options.catalogClient ?? null;
  if (!dryRun) {
    if (!rawClient) {
      throw new Error("Importação real bloqueada: cliente de hikari-catalog ausente.");
    }
    if (!options.backupManifest || !options.backupManifest.integrityVerified || options.backupFilesVerified !== true) {
      throw new Error(
        "Importação real bloqueada: backup verificável de hikari-catalog (dump, evidência de restore e exportação exclusiva) não validado.",
      );
    }
    if (typeof rawClient.transaction !== "function") {
      throw new Error("Importação real bloqueada: cliente hikari-catalog não suporta transações.");
    }
  }

  const readClient = rawClient ? createReadOnlyClientProxy(rawClient) : null;
  const writeClient = !dryRun && rawClient ? createTransactionalClientProxy(rawClient) : null;

  let readinessBefore: CatalogPrimaryImportReport["readinessBefore"] = null;
  if (readClient) {
    const r = await verifyTursoCatalogPrimaryReadiness({
      clientOverride: readClient,
      searchModeOverride: "fts5_hybrid",
      bypassCache: true,
    });
    readinessBefore = {
      ready: r.ready,
      currentVersion: r.currentVersion,
      expectedVersion: r.expectedVersion,
      ...(r.errorMessage ? { errorMessage: r.errorMessage } : {}),
    };
    if (!dryRun && !r.ready) {
      throw new Error(
        `Schema de hikari-catalog não está pronto para importação: ${r.errorMessage ?? "incompleto"}. Execute scripts/provision-turso-catalog-primary-fts5.ts antes de importar.`,
      );
    }
  }

  const minDelayMs = Math.max(0, options.minDelayMs ?? STAGE1_DEFAULT_MIN_DELAY_MS);
  const maxRetries = Math.max(0, options.maxRetries ?? STAGE1_DEFAULT_MAX_RETRIES);
  const baseBackoffMs = Math.max(1, options.baseBackoffMs ?? STAGE1_DEFAULT_BASE_BACKOFF_MS);
  const timeoutMs = Math.max(1_000, options.timeoutMs ?? STAGE1_DEFAULT_TIMEOUT_MS);

  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  const kitsu =
    options.kitsuClient ??
    new KitsuApiClient({
      minDelayMs,
      maxRetries,
      baseBackoffMs,
      timeoutMs,
    });
  const kitsuStatsBefore = kitsu.getStats();
  const log = options.onLog ?? (() => {});

  // Carrega IDs existentes para contabilizar exatamente registros exclusivos do Hikari preservados
  const preExistingAnimeIds = new Set<string>();
  if (readClient) {
    try {
      const existingIdsRes = await readClient.execute(`SELECT "id" FROM "catalog_anime"`);
      for (const row of existingIdsRes.rows) {
        const id = String((row as Record<string, unknown>).id ?? "");
        if (id) preExistingAnimeIds.add(id);
      }
    } catch {
      // Se catalog_anime não existir em DRY_RUN, readinessBefore já reporta o problema.
    }
  }

  const initialCp = options.initialCheckpoint ?? null;
  const checkpoint: KitsuStage1Checkpoint = initialCp
    ? {
        stage: KITSU_STAGE_1_ID,
        targetDb: KITSU_STAGE_1_TARGET_DB,
        version: KITSU_STAGE_1_CHECKPOINT_VERSION,
        mode: dryRun ? "DRY_RUN" : "EXECUTE",
        startedAt: initialCp.startedAt,
        updatedAt: startedAt,
        nextPageUrl: initialCp.nextPageUrl,
        pagesCompleted: initialCp.pagesCompleted,
        persistedAnimeIds: [...initialCp.persistedAnimeIds],
        dryRunSimulatedAnimeIds: [...initialCp.dryRunSimulatedAnimeIds],
        failedAnimes: initialCp.failedAnimes.map((e) => ({ ...e })),
        pendingAnimes: initialCp.pendingAnimes.map((e) => ({ ...e })),
        conflicts: initialCp.conflicts.map((e) => ({ ...e })),
        listPaginationIncomplete: initialCp.listPaginationIncomplete,
        partial: isPartial || initialCp.partial,
        completed: false,
      }
    : {
        stage: KITSU_STAGE_1_ID,
        targetDb: KITSU_STAGE_1_TARGET_DB,
        version: KITSU_STAGE_1_CHECKPOINT_VERSION,
        mode: dryRun ? "DRY_RUN" : "EXECUTE",
        startedAt,
        updatedAt: startedAt,
        nextPageUrl: options.startPageUrl ?? null,
        pagesCompleted: 0,
        persistedAnimeIds: [],
        dryRunSimulatedAnimeIds: [],
        failedAnimes: [],
        pendingAnimes: [],
        conflicts: [],
        listPaginationIncomplete: false,
        partial: isPartial,
        completed: false,
      };

  // Mantém mapas sincronizados; qualquer anime falho/pendente NUNCA entra no skipSet!
  const failedMap = new Map<number, KitsuStage1FailedAnimeEntry>();
  for (const f of checkpoint.failedAnimes) {
    failedMap.set(f.kitsuId, { ...f });
  }
  const pendingMap = new Map<string, { kitsuId: number; canonicalId: string; reason: string }>();
  for (const p of checkpoint.pendingAnimes) {
    pendingMap.set(p.canonicalId, { ...p });
  }
  const conflictsByKey = new Map<string, CatalogPrimaryConflictEntry>();
  for (const c of checkpoint.conflicts) {
    conflictsByKey.set(`${c.canonicalId}:${c.reason}:${c.conflictingId}`, { ...c });
  }

  const failedCanonicalIds = new Set([
    ...Array.from(failedMap.values()).map((f) => f.canonicalId),
    ...Array.from(pendingMap.keys()),
    ...Array.from(conflictsByKey.values()).map((c) => c.canonicalId),
  ]);

  const anomalies: string[] = [];

  // Em EXECUTE com retomada, NUNCA confiar apenas em persistedAnimeIds do checkpoint:
  // conferir cada ID diretamente em hikari-catalog (id canônico e kitsuId correspondente).
  let verifiedPersistedIds: string[] = [];
  if (!dryRun && readClient && checkpoint.persistedAnimeIds.length > 0) {
    const candidates = checkpoint.persistedAnimeIds.filter((id) => !failedCanonicalIds.has(id));
    if (candidates.length > 0) {
      const verification = await verifyPersistedAnimeIdsInCatalog(readClient, candidates);
      verifiedPersistedIds = verification.verified;
      for (const bad of verification.unverified) {
        pendingMap.set(bad.canonicalId, bad);
        failedCanonicalIds.add(bad.canonicalId);
        anomalies.push(
          `ID declarado em persistedAnimeIds não confirmado em hikari-catalog (${bad.canonicalId}: ${bad.reason}) — será reprocessado.`,
        );
      }
    }
  } else if (dryRun) {
    verifiedPersistedIds = checkpoint.persistedAnimeIds.filter((id) => !failedCanonicalIds.has(id));
  }

  // Em EXECUTE, pula somente IDs confirmados no banco e sem falha/pendência/conflito.
  // Em DRY_RUN, nunca mistura simulados em persistedAnimeIds.
  const persistedSet = new Set(verifiedPersistedIds);
  const dryRunSimulatedSet = new Set(
    checkpoint.dryRunSimulatedAnimeIds.filter((id) => !failedCanonicalIds.has(id)),
  );
  const skipSet = dryRun ? dryRunSimulatedSet : persistedSet;

  const seenKitsuIdsInRun = new Set<string>();
  const seenMalIdOwner = new Map<number, string>();
  const seenAnilistIdOwner = new Map<number, string>();

  const preservedFieldCounts: Record<string, number> = {};

  let kitsuMetaCount: number | null = null;
  let pagesFetched = 0;
  let animesReceivedFromKitsu = 0;
  let animesSkippedFromCheckpoint = 0;
  let retriedFromCheckpoint = 0;
  let inserted = 0;
  let updated = 0;
  let unchanged = 0;
  let titlesCount = 0;
  let aliasesCount = 0;
  let idAliasesCount = 0;
  let externalKitsuIds = 0;
  let externalMalIds = 0;
  let externalAnilistIds = 0;
  let animesWithPreservedFields = 0;
  let mutationsAttempted = 0;
  let mutationsExecuted = 0;
  let listPaginationIncomplete = false;

  const coverage = {
    hasMalId: 0,
    hasAnilistId: 0,
    hasCover: 0,
    hasBanner: 0,
    hasSynopsis: 0,
    hasSeasonAndYear: 0,
    hasGenres: 0,
    hasTitleRomaji: 0,
    hasTitleEnglish: 0,
    hasTitleNative: 0,
  };

  const syncCheckpointSnapshot = async (forceCompleted?: boolean): Promise<void> => {
    checkpoint.persistedAnimeIds = Array.from(persistedSet);
    checkpoint.dryRunSimulatedAnimeIds = Array.from(dryRunSimulatedSet);
    checkpoint.failedAnimes = Array.from(failedMap.values());
    checkpoint.pendingAnimes = Array.from(pendingMap.values());
    checkpoint.conflicts = Array.from(conflictsByKey.values());
    checkpoint.listPaginationIncomplete = listPaginationIncomplete;
    checkpoint.partial =
      isPartial ||
      Boolean(checkpoint.nextPageUrl) ||
      failedMap.size > 0 ||
      pendingMap.size > 0 ||
      listPaginationIncomplete;
    checkpoint.updatedAt = new Date().toISOString();
    if (forceCompleted !== undefined) {
      checkpoint.completed = forceCompleted;
    }
    await options.onCheckpoint?.(checkpoint);
  };

  const recordConflict = (entry: CatalogPrimaryConflictEntry, reason: string): void => {
    conflictsByKey.set(`${entry.canonicalId}:${entry.reason}:${entry.conflictingId}`, entry);
    pendingMap.set(entry.canonicalId, {
      kitsuId: entry.kitsuId,
      canonicalId: entry.canonicalId,
      reason,
    });
    persistedSet.delete(entry.canonicalId);
  };

  const processAnimeResource = async (
    item: Awaited<ReturnType<KitsuApiClient["fetchAnimeById"]>>["item"],
    included: Awaited<ReturnType<KitsuApiClient["fetchAnimeById"]>>["included"],
  ): Promise<void> => {
    if (!item?.id) return;
    const kitsuId = Number(item.id);
    if (!Number.isSafeInteger(kitsuId) || kitsuId <= 0) {
      anomalies.push(`Anime com ID Kitsu inválido ignorado: "${String(item.id)}"`);
      return;
    }

    const canonicalId = `kitsu-${kitsuId}`;
    seenKitsuIdsInRun.add(canonicalId);
    animesReceivedFromKitsu += 1;

    if (skipSet.has(canonicalId)) {
      animesSkippedFromCheckpoint += 1;
      return;
    }

    try {
      const bundle = mapKitsuAnimeBundle({
        anime: item,
        animeIncluded: included,
      });
      const a = bundle.anime;

      // Checa duplicidade intra-Kitsu de malId / anilistId
      if (a.malId !== null) {
        const owner = seenMalIdOwner.get(a.malId);
        if (owner && owner !== canonicalId) {
          recordConflict(
            {
              kitsuId,
              canonicalId,
              reason: "intra_kitsu_mal_id_duplicate",
              conflictingId: owner,
              field: "malId",
              value: a.malId,
            },
            `intra_kitsu_mal_id_duplicate:${a.malId}:${owner}`,
          );
          if (!dryRun) await syncCheckpointSnapshot(false);
          return;
        }
        seenMalIdOwner.set(a.malId, canonicalId);
      }

      if (a.anilistId !== null) {
        const owner = seenAnilistIdOwner.get(a.anilistId);
        if (owner && owner !== canonicalId) {
          recordConflict(
            {
              kitsuId,
              canonicalId,
              reason: "intra_kitsu_anilist_id_duplicate",
              conflictingId: owner,
              field: "anilistId",
              value: a.anilistId,
            },
            `intra_kitsu_anilist_id_duplicate:${a.anilistId}:${owner}`,
          );
          if (!dryRun) await syncCheckpointSnapshot(false);
          return;
        }
        seenAnilistIdOwner.set(a.anilistId, canonicalId);
      }

      // Checa conflitos e campos existentes no hikari-catalog (id, kitsuId, malId, anilistId)
      let existingRow: Record<string, unknown> | null = null;
      if (readClient) {
        const whereParts = [`"id" = ?`, `"kitsuId" = ?`];
        const args: Array<string | number> = [canonicalId, kitsuId];
        if (a.malId !== null) {
          whereParts.push(`"malId" = ?`);
          args.push(a.malId);
        }
        if (a.anilistId !== null) {
          whereParts.push(`"anilistId" = ?`);
          args.push(a.anilistId);
        }
        const checkRes = await readClient.execute({
          sql: `SELECT * FROM "catalog_anime" WHERE ${whereParts.join(" OR ")}`,
          args,
        });

        for (const rawRow of checkRes.rows) {
          const row = rowToRecord(checkRes.columns, rawRow);
          const rowId = String(row.id ?? "");
          const rowKitsuId = row.kitsuId !== null && row.kitsuId !== undefined ? Number(row.kitsuId) : null;
          const rowMalId = row.malId !== null && row.malId !== undefined ? Number(row.malId) : null;
          const rowAnilistId = row.anilistId !== null && row.anilistId !== undefined ? Number(row.anilistId) : null;

          if (rowId === canonicalId) {
            if (rowKitsuId !== null && rowKitsuId > 0 && rowKitsuId !== kitsuId) {
              recordConflict(
                {
                  kitsuId,
                  canonicalId,
                  reason: "id_kitsu_mismatch",
                  conflictingId: rowId,
                  field: "kitsuId",
                  value: rowKitsuId,
                },
                `id_kitsu_mismatch:${rowKitsuId}`,
              );
              if (!dryRun) await syncCheckpointSnapshot(false);
              return;
            }
            existingRow = row;
          } else {
            if (rowKitsuId === kitsuId) {
              recordConflict(
                {
                  kitsuId,
                  canonicalId,
                  reason: "kitsu_id_conflict",
                  conflictingId: rowId,
                  field: "kitsuId",
                  value: kitsuId,
                },
                `kitsu_id_conflict:${rowId}`,
              );
              if (!dryRun) await syncCheckpointSnapshot(false);
              return;
            }
            if (a.malId !== null && rowMalId === a.malId) {
              recordConflict(
                {
                  kitsuId,
                  canonicalId,
                  reason: "mal_id_conflict",
                  conflictingId: rowId,
                  field: "malId",
                  value: a.malId,
                },
                `mal_id_conflict:${a.malId}:${rowId}`,
              );
              if (!dryRun) await syncCheckpointSnapshot(false);
              return;
            }
            if (a.anilistId !== null && rowAnilistId === a.anilistId) {
              recordConflict(
                {
                  kitsuId,
                  canonicalId,
                  reason: "anilist_id_conflict",
                  conflictingId: rowId,
                  field: "anilistId",
                  value: a.anilistId,
                },
                `anilist_id_conflict:${a.anilistId}:${rowId}`,
              );
              if (!dryRun) await syncCheckpointSnapshot(false);
              return;
            }
          }
        }
      }

      const nowIso = new Date().toISOString();
      const statements = buildCatalogUpsertStatements(bundle, nowIso);
      mutationsAttempted += statements.length;

      let action: "inserted" | "updated" | "unchanged";
      if (!existingRow) {
        action = "inserted";
      } else {
        const mergeCheck = inspectMergeAgainstExistingRow(existingRow, a);
        if (mergeCheck.preservedFields.length > 0) {
          animesWithPreservedFields += 1;
          for (const f of mergeCheck.preservedFields) {
            preservedFieldCounts[f] = (preservedFieldCounts[f] ?? 0) + 1;
          }
        }
        action = mergeCheck.willUpdate ? "updated" : "unchanged";
      }

      if (!dryRun && writeClient) {
        await writeClient.batch(statements, "write");
        mutationsExecuted += statements.length;
        // Só registra como gravado após confirmação do commit transacional!
        persistedSet.add(canonicalId);
        failedMap.delete(kitsuId);
        pendingMap.delete(canonicalId);
        for (const key of Array.from(conflictsByKey.keys())) {
          if (key.startsWith(`${canonicalId}:`)) conflictsByKey.delete(key);
        }
        await syncCheckpointSnapshot(false);
      } else {
        dryRunSimulatedSet.add(canonicalId);
        failedMap.delete(kitsuId);
        pendingMap.delete(canonicalId);
      }

      if (action === "inserted") inserted += 1;
      else if (action === "updated") updated += 1;
      else unchanged += 1;

      const distinctTitles = new Set(
        [a.title, a.titleRomaji, a.titleEnglish, a.titleNative].filter(
          (v): v is string => typeof v === "string" && v.trim().length > 0,
        ),
      );
      titlesCount += distinctTitles.size;
      aliasesCount += bundle.aliases.length;
      idAliasesCount += bundle.idAliases.length;
      externalKitsuIds += 1;
      if (a.malId !== null) {
        externalMalIds += 1;
        coverage.hasMalId += 1;
      }
      if (a.anilistId !== null) {
        externalAnilistIds += 1;
        coverage.hasAnilistId += 1;
      }
      if (bundle.coverage.hasCover) coverage.hasCover += 1;
      if (bundle.coverage.hasBanner) coverage.hasBanner += 1;
      if (bundle.coverage.hasSynopsis) coverage.hasSynopsis += 1;
      if (bundle.coverage.hasSeasonAndYear) coverage.hasSeasonAndYear += 1;
      if (a.genres.length > 0) coverage.hasGenres += 1;
      if (a.titleRomaji) coverage.hasTitleRomaji += 1;
      if (a.titleEnglish) coverage.hasTitleEnglish += 1;
      if (a.titleNative) coverage.hasTitleNative += 1;

      for (const w of bundle.warnings) {
        anomalies.push(`${canonicalId}: ${w}`);
      }
    } catch (error) {
      const msg = sanitizeKitsuErrorMessage(error);
      failedMap.set(kitsuId, { kitsuId, canonicalId, error: msg });
      pendingMap.set(canonicalId, { kitsuId, canonicalId, reason: `error:${msg}` });
      persistedSet.delete(canonicalId);
      dryRunSimulatedSet.delete(canonicalId);
      anomalies.push(`Falha ao processar kitsu-${kitsuId}: ${msg}`);
      if (!dryRun) {
        await syncCheckpointSnapshot(false);
      }
    }
  };

  // Na retomada, reprocessa primeiro todos os animes com falha ou pendência
  // (nunca pula animes não gravados!). Consulta somente /anime/{id}?include=categories,genres,mappings.
  const retryEntriesMap = new Map<number, { kitsuId: number; canonicalId: string }>();
  for (const f of failedMap.values()) {
    retryEntriesMap.set(f.kitsuId, { kitsuId: f.kitsuId, canonicalId: f.canonicalId });
  }
  for (const p of pendingMap.values()) {
    if (!retryEntriesMap.has(p.kitsuId)) {
      retryEntriesMap.set(p.kitsuId, { kitsuId: p.kitsuId, canonicalId: p.canonicalId });
    }
  }
  if (initialCp && retryEntriesMap.size > 0 && !(options.animeIds && options.animeIds.length > 0)) {
    const failedToRetry = Array.from(retryEntriesMap.values());
    for (const entry of failedToRetry) {
      retriedFromCheckpoint += 1;
      try {
        const res = await kitsu.fetchAnimeById(entry.kitsuId);
        pagesFetched += 1;
        if (!res.item) {
          pendingMap.set(entry.canonicalId, {
            kitsuId: entry.kitsuId,
            canonicalId: entry.canonicalId,
            reason: "anime_not_found_in_kitsu",
          });
          anomalies.push(`Retry de kitsu-${entry.kitsuId}: anime não encontrado no Kitsu.`);
          continue;
        }
        await processAnimeResource(res.item, res.included);
      } catch (error) {
        const msg = sanitizeKitsuErrorMessage(error);
        failedMap.set(entry.kitsuId, {
          kitsuId: entry.kitsuId,
          canonicalId: entry.canonicalId,
          error: msg,
        });
        pendingMap.set(entry.canonicalId, {
          kitsuId: entry.kitsuId,
          canonicalId: entry.canonicalId,
          reason: `retry_failed:${msg}`,
        });
        anomalies.push(`Falha no retry de kitsu-${entry.kitsuId}: ${msg}`);
      }
    }
    await syncCheckpointSnapshot(false);
  }

  if (options.animeIds && options.animeIds.length > 0) {
    for (const id of options.animeIds) {
      try {
        const res = await kitsu.fetchAnimeById(id);
        pagesFetched += 1;
        if (!res.item) {
          pendingMap.set(`kitsu-${id}`, {
            kitsuId: id,
            canonicalId: `kitsu-${id}`,
            reason: "anime_not_found_in_kitsu",
          });
          anomalies.push(`Anime kitsu-${id} não encontrado no Kitsu.`);
          continue;
        }
        await processAnimeResource(res.item, res.included);
      } catch (error) {
        const msg = sanitizeKitsuErrorMessage(error);
        failedMap.set(id, { kitsuId: id, canonicalId: `kitsu-${id}`, error: msg });
        pendingMap.set(`kitsu-${id}`, {
          kitsuId: id,
          canonicalId: `kitsu-${id}`,
          reason: `fetch_failed:${msg}`,
        });
      }
    }
    checkpoint.nextPageUrl = null;
    await syncCheckpointSnapshot(false);
  } else {
    const maxPages =
      options.maxPages !== undefined ? Math.max(1, options.maxPages) : MAX_FULL_CATALOG_PAGES;
    let nextUrl: string | undefined = checkpoint.nextPageUrl ?? undefined;
    const visitedPageUrls = new Set<string>();

    for (let page = 0; page < maxPages; page += 1) {
      const visitKey = nextUrl ?? "__INITIAL_PAGE__";
      if (visitedPageUrls.has(visitKey)) {
        listPaginationIncomplete = true;
        anomalies.push(`Ciclo detectado na paginação /anime em ${visitKey}.`);
        await syncCheckpointSnapshot(false);
        break;
      }
      visitedPageUrls.add(visitKey);

      let pageRes: Awaited<ReturnType<KitsuApiClient["fetchAnimePage"]>>;
      try {
        pageRes = await kitsu.fetchAnimePage(nextUrl);
      } catch (error) {
        const msg = sanitizeKitsuErrorMessage(error);
        listPaginationIncomplete = true;
        // Mantém checkpoint.nextPageUrl apontando para a página que falhou (nunca avança!).
        checkpoint.nextPageUrl = nextUrl ?? null;
        anomalies.push(`Falha ao buscar página /anime (${visitKey}): ${msg}`);
        await syncCheckpointSnapshot(false);
        break;
      }

      pagesFetched += 1;
      if (kitsuMetaCount === null && pageRes.totalCount !== null) {
        kitsuMetaCount = pageRes.totalCount;
      }
      if (pageRes.incompleteResponse) {
        listPaginationIncomplete = true;
        anomalies.push("Paginação /anime incompleta: página cheia sem links.next explícito.");
      }

      // Processamento estritamente sequencial (concurrency = 1) para respeitar rate limit / 429
      for (const item of pageRes.items) {
        await processAnimeResource(item, pageRes.included);
      }

      checkpoint.pagesCompleted += 1;
      checkpoint.nextPageUrl = pageRes.nextUrl;
      await syncCheckpointSnapshot(false);

      if (pagesFetched === 1 || pagesFetched % 25 === 0 || !pageRes.nextUrl) {
        log(
          `[hikari-catalog:${dryRun ? "DRY_RUN" : "EXECUTE"}] página=${pagesFetched} recebidos=${animesReceivedFromKitsu} ins=${inserted} upd=${updated} unch=${unchanged} conflitos=${conflictsByKey.size} falhas=${failedMap.size}`,
        );
      }

      if (!pageRes.nextUrl) break;
      nextUrl = pageRes.nextUrl;
    }

    if (checkpoint.nextPageUrl) {
      listPaginationIncomplete = true;
      if (options.maxPages === undefined && pagesFetched >= MAX_FULL_CATALOG_PAGES) {
        anomalies.push(
          `Limite de segurança de ${MAX_FULL_CATALOG_PAGES} páginas atingido sem links.next === null.`,
        );
      }
    }
  }

  let exclusiveHikariRecordsPreserved = 0;
  for (const preId of preExistingAnimeIds) {
    if (!seenKitsuIdsInRun.has(preId)) {
      exclusiveHikariRecordsPreserved += 1;
    }
  }

  const kitsuStatsAfter = kitsu.getStats();
  const recoveredFailures = Math.max(
    0,
    kitsuStatsAfter.recoveredFailures - kitsuStatsBefore.recoveredFailures,
  );
  const unrecoveredFailures = Math.max(
    0,
    kitsuStatsAfter.unrecoveredFailures - kitsuStatsBefore.unrecoveredFailures,
  );

  const conflicts = Array.from(conflictsByKey.values());
  const failedAnimes = Array.from(failedMap.values()).map((f) => ({
    kitsuId: f.kitsuId,
    error: f.error,
  }));
  const pendingAnimes = Array.from(pendingMap.values());

  let readinessAfter: CatalogPrimaryImportReport["readinessAfter"] = null;
  let fts5IntegrityAfter: CatalogPrimaryImportReport["fts5IntegrityAfter"] = null;
  let actualDbCounts: CatalogPrimaryActualDbCounts | null = null;

  const blockingIssues: string[] = [];
  if (isPartial) blockingIssues.push(`partial_run:${partialFlags.join(",")}`);
  if (listPaginationIncomplete) blockingIssues.push("list_pagination_incomplete");
  if (conflicts.length > 0) blockingIssues.push(`conflicts:${conflicts.length}`);
  if (failedAnimes.length > 0) blockingIssues.push(`failed_animes:${failedAnimes.length}`);
  if (pendingAnimes.length > 0) blockingIssues.push(`pending_animes:${pendingAnimes.length}`);
  if (unrecoveredFailures > 0) blockingIssues.push(`unrecovered_kitsu_failures:${unrecoveredFailures}`);

  if (readClient) {
    try {
      actualDbCounts = await readActualCatalogPrimaryCounts(readClient);
    } catch (error) {
      blockingIssues.push(`count_query_failed:${sanitizeKitsuErrorMessage(error)}`);
    }
    if (!dryRun) {
      const rAfter = await verifyTursoCatalogPrimaryReadiness({
        clientOverride: readClient,
        searchModeOverride: "fts5_hybrid",
        bypassCache: true,
        timeoutMs: STAGE1_FINAL_VERIFICATION_TIMEOUT_MS,
      });
      readinessAfter = {
        ready: rAfter.ready,
        currentVersion: rAfter.currentVersion,
        expectedVersion: rAfter.expectedVersion,
        ...(rAfter.errorMessage ? { errorMessage: rAfter.errorMessage } : {}),
      };
      if (!rAfter.ready) {
        const reason = rAfter.errorMessage ?? "unknown";
        log(`[hikari-catalog:verify] readiness_after_failed: ${reason}`);
        blockingIssues.push(`readiness_after_failed:${reason}`);
      }

      try {
        const fts = await verifyTursoCatalogSearchFts5Integrity({
          clientOverride: rawClient ?? readClient,
          catalogPrimary: true,
          timeoutMs: STAGE1_FINAL_VERIFICATION_TIMEOUT_MS,
        });
        fts5IntegrityAfter = {
          ok: fts.ok,
          animeCount: fts.animeCount,
          ftsCount: fts.ftsCount,
          error: fts.internalIntegrityError,
        };
        if (!fts.ok) {
          const reason = fts.internalIntegrityError ?? "mismatch";
          log(`[hikari-catalog:verify] fts5_integrity_failed: ${reason}`);
          blockingIssues.push(`fts5_integrity_failed:${reason}`);
        }
      } catch (error) {
        const reason = sanitizeKitsuErrorMessage(error);
        log(`[hikari-catalog:verify] fts5_integrity_check_failed: ${reason}`);
        fts5IntegrityAfter = {
          ok: false,
          animeCount: 0,
          ftsCount: 0,
          error: reason,
        };
        blockingIssues.push(`fts5_integrity_failed:${reason}`);
      }
    }
  }

  const completed =
    !isPartial &&
    !checkpoint.nextPageUrl &&
    !listPaginationIncomplete &&
    blockingIssues.length === 0;

  await syncCheckpointSnapshot(completed);

  const ok =
    dryRun
      ? conflicts.length === 0 &&
        failedAnimes.length === 0 &&
        unrecoveredFailures === 0 &&
        !listPaginationIncomplete
      : completed && Boolean(readinessAfter?.ready) && Boolean(fts5IntegrityAfter?.ok);

  const finishedAtMs = Date.now();

  return {
    mode: dryRun ? "DRY_RUN" : "EXECUTE",
    targetDb: "hikari-catalog",
    stage: KITSU_STAGE_1_ID,
    checkpointVersion: KITSU_STAGE_1_CHECKPOINT_VERSION,
    persistedAnimeIdsCount: persistedSet.size,
    retriedFromCheckpoint,
    rateLimit: {
      concurrency: 1,
      minDelayMs,
      maxRetries,
      baseBackoffMs,
      recoveredFailures,
      unrecoveredFailures,
    },
    startedAt,
    finishedAt: new Date(finishedAtMs).toISOString(),
    durationMs: finishedAtMs - startedAtMs,
    source: "https://kitsu.io/api/edge",
    kitsuMetaCount,
    isPartial,
    pagesFetched,
    animesReceivedFromKitsu,
    animesSkippedFromCheckpoint,
    inserted,
    updated,
    unchanged,
    titlesCount,
    aliasesCount,
    idAliasesCount,
    externalIds: {
      kitsuIds: externalKitsuIds,
      malIds: externalMalIds,
      anilistIds: externalAnilistIds,
    },
    preservedHikariMetadata: {
      animesWithPreservedFields,
      preservedFieldCounts,
      exclusiveFieldsProtected: [...EXCLUSIVE_HIKARI_FIELDS],
      manualFieldsProtected: [...PROTECTED_MANUAL_FIELDS],
      kitsuOwnedFields: [...KITSU_OWNED_CATALOG_FIELDS],
    },
    exclusiveHikariRecordsPreserved,
    conflicts,
    failedAnimes,
    pendingAnimes,
    anomalies,
    coverage,
    mutationsAttempted,
    mutationsExecuted,
    readinessBefore,
    readinessAfter,
    fts5IntegrityAfter,
    actualDbCounts,
    backupManifestPath: options.backupManifestPath ?? null,
    checkpointPath: options.checkpointPath ?? null,
    completed,
    ok,
    blockingIssues,
  };
}

function parsePositiveIntArg(args: string[], prefix: string): number | undefined {
  const raw = parseArgValue(args, prefix);
  if (raw === undefined) return undefined;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`Valor inválido para ${prefix}: "${raw}".`);
  }
  return parsed;
}

export interface Stage1CliTestDependencies {
  /** Cliente SQLite/libSQL local isolado. Nunca é obtido de variáveis de ambiente. */
  catalogClient: Client;
  /** Cliente Kitsu simulado; o harness não instancia o cliente HTTP real. */
  kitsuClient: KitsuApiClient;
  onLog?: (message: string) => void;
}

type Stage1CliResult =
  | CatalogPrimaryImportReport
  | Stage1PreflightReport
  | CatalogPrimaryBackupResult;

async function runStage1Cli(
  args: string[],
  testDependencies?: Stage1CliTestDependencies,
): Promise<Stage1CliResult> {
  validateCliArgs(args);

  const preflight = args.includes("--preflight");
  const backupOnly = args.includes("--backup-only");
  const execute = args.includes("--execute");
  const confirm = args.includes("--confirm");
  const resume = args.includes("--resume");
  const dryRun = !execute;
  const writeOutput = (message: string) => {
    if (testDependencies?.onLog) testDependencies.onLog(message);
    else console.log(message);
  };

  if (preflight && (execute || backupOnly)) {
    throw new Error("Não combine --preflight com --execute ou --backup-only.");
  }
  if (backupOnly && execute) {
    throw new Error("Não combine --backup-only com --execute.");
  }
  if (!dryRun && !confirm) {
    throw new Error("Execução real bloqueada: use --execute --confirm (padrão é --dry-run).");
  }
  if (
    testDependencies &&
    (!execute || preflight || backupOnly || !testDependencies.catalogClient || !testDependencies.kitsuClient)
  ) {
    throw new Error(
      "Injeção de dependências permitida somente no harness de teste EXECUTE, com SQLite e Kitsu simulados obrigatórios.",
    );
  }

  const maxPagesRaw = parseArgValue(args, "--max-pages");
  let maxPages: number | undefined;
  if (maxPagesRaw !== undefined) {
    const parsed = Number(maxPagesRaw);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
      throw new Error("Valor inválido para --max-pages: " + maxPagesRaw + ".");
    }
    maxPages = parsed;
  }

  const animeIdsRaw = parseArgValue(args, "--anime-ids");
  let animeIds: number[] | undefined;
  if (animeIdsRaw !== undefined) {
    animeIds = animeIdsRaw.split(",").map((part) => {
      const clean = part.trim();
      const n = Number(clean);
      if (!clean || !Number.isSafeInteger(n) || n <= 0) {
        throw new Error("ID Kitsu inválido em --anime-ids: \"" + clean + "\".");
      }
      return n;
    });
  }

  const minDelayMs = parsePositiveIntArg(args, "--min-delay-ms");
  const maxRetries = parsePositiveIntArg(args, "--max-retries");
  const baseBackoffMs = parsePositiveIntArg(args, "--base-backoff-ms");
  const timeoutMs = parsePositiveIntArg(args, "--timeout-ms");

  if (!dryRun && (maxPages !== undefined || animeIds !== undefined)) {
    throw new Error(
      "Importação real bloqueada: --max-pages e --anime-ids só são permitidos em --dry-run.",
    );
  }

  const checkpointPath =
    parseArgValue(args, "--checkpoint") ?? ".kitsu-stage1-catalog-checkpoint.json";
  const reportPath = parseArgValue(args, "--report");
  const outputDir = parseArgValue(args, "--output-dir") ?? "./backups/hikari-catalog";
  const batchId = parseArgValue(args, "--batch-id");
  const backupManifestPath = parseArgValue(args, "--backup-manifest");

  // O caminho normal lê exclusivamente TURSO_CATALOG_PRIMARY_*.
  // O harness recebe cliente SQLite por parâmetro e nunca consulta ambiente/credenciais.
  const catalogCfg = testDependencies ? null : readTursoCatalogPrimaryConfig();
  if (
    !testDependencies &&
    (backupOnly || !dryRun) &&
    (!catalogCfg?.configured || !catalogCfg.url || !catalogCfg.authToken)
  ) {
    throw new Error(
      "Credenciais ausentes para hikari-catalog (" +
        (catalogCfg?.reason ?? "unavailable") +
        "). Defina TURSO_CATALOG_PRIMARY_DATABASE_URL e TURSO_CATALOG_PRIMARY_AUTH_TOKEN.",
    );
  }

  let verifiedManifest: CatalogPrimaryBackupManifest | null = null;
  let backupFilesVerified = false;
  if (!dryRun) {
    if (!backupManifestPath) {
      throw new Error(
        "Importação real bloqueada: informe --backup-manifest=<manifest.json> gerado previamente com --backup-only.",
      );
    }
    const check = await verifySingleDbBackupManifest(backupManifestPath);
    if (!check.valid || !check.manifest) {
      throw new Error("Backup inválido ou não verificável: " + check.errors.join("; "));
    }
    verifiedManifest = check.manifest;
    backupFilesVerified = true;
  }

  let initialCheckpoint: KitsuStage1Checkpoint | null = null;
  if (resume && existsSync(resolve(checkpointPath))) {
    initialCheckpoint = loadStage1CheckpointFile(checkpointPath, { forExecute: !dryRun });
  }

  let client: Client | null = testDependencies?.catalogClient ?? null;
  try {
    if (!testDependencies && catalogCfg?.configured && catalogCfg.url && catalogCfg.authToken) {
      client = createClient({
        url: toHttpLibsqlUrl(catalogCfg.url),
        authToken: catalogCfg.authToken,
      });
      writeOutput("[hikari-catalog] conectado (" + redactHost(catalogCfg.url) + ")");
    } else if (!testDependencies && !preflight) {
      writeOutput(
        "[hikari-catalog] sem credenciais configuradas — executando DRY-RUN apenas contra API Kitsu.",
      );
    }

    if (preflight) {
      const preflightReport = await runStage1Preflight({
        catalogClient: client,
        minDelayMs,
        maxRetries,
        baseBackoffMs,
        timeoutMs,
      });
      writeOutput(JSON.stringify(preflightReport, null, 2));
      if (!preflightReport.ok) process.exitCode = 1;
      return preflightReport;
    }

    if (backupOnly) {
      const backupRes = await createCatalogPrimaryBackupAndExport(client!, {
        outputDir,
        batchId,
        onLog: writeOutput,
      });
      writeOutput(JSON.stringify(backupRes, null, 2));
      if (!backupRes.ok) process.exitCode = 1;
      return backupRes;
    }

    const report = await runKitsuCatalogPrimaryImport({
      dryRun,
      confirm,
      animeIds,
      maxPages,
      initialCheckpoint,
      checkpointPath,
      catalogClient: client,
      kitsuClient: testDependencies?.kitsuClient,
      backupManifest: verifiedManifest,
      backupFilesVerified,
      backupManifestPath: backupManifestPath ? resolve(backupManifestPath) : null,
      minDelayMs,
      maxRetries,
      baseBackoffMs,
      timeoutMs,
      onCheckpoint: (cp) => {
        if (!dryRun || args.includes("--save-checkpoint")) {
          const abs = resolve(checkpointPath);
          mkdirSync(dirname(abs), { recursive: true });
          writeFileSync(abs, JSON.stringify(cp, null, 2), "utf8");
        }
      },
      onLog: writeOutput,
    });

    if (reportPath) {
      const absReport = resolve(reportPath);
      mkdirSync(dirname(absReport), { recursive: true });
      writeFileSync(absReport, JSON.stringify(report, null, 2), "utf8");
      writeOutput("[hikari-catalog] relatório salvo em " + reportPath);
    }

    writeOutput(JSON.stringify(report, null, 2));
    if (!dryRun && (!report.ok || !report.completed)) process.exitCode = 1;
    return report;
  } finally {
    // Clientes injetados pertencem ao harness, que precisa inspecionar/fechar o SQLite.
    if (client && !testDependencies) {
      try {
        client.close();
      } catch {
        // ignore close errors
      }
    }
  }
}

/**
 * Executa o mesmo handler de argumentos usado pela CLI, mas exige dependências
 * locais/simuladas. A entrada de produção nunca chama esta função.
 */
export async function runStage1CliForTest(
  args: string[],
  dependencies: Stage1CliTestDependencies,
): Promise<CatalogPrimaryImportReport> {
  const result = await runStage1Cli(args, dependencies);
  if (!("mutationsExecuted" in result)) {
    throw new Error("O harness CLI esperava um relatório de importação da Etapa 1.");
  }
  return result;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("--execute")) {
    throw new Error("Importação Stage 1 legada bloqueada: o caminho API-driven foi desativado durante a migração para o importador offline auditado.");
  }
  await runStage1Cli(args);
}

const isEntrypoint =
  typeof process.argv[1] === "string" &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isEntrypoint) {
  main().catch((error) => {
    console.error(
      "[hikari-catalog:import] falha:",
      error instanceof Error ? error.message : "erro desconhecido",
    );
    process.exitCode = 1;
  });
}

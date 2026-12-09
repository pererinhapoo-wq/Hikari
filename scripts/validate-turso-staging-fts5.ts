import { randomBytes } from "node:crypto";
import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import type { Client, InArgs, InStatement, ResultSet } from "@libsql/client/web";
import { searchLocalCatalogAnime } from "../src/lib/catalog-server-overlay.server";
import { BLOCKED_ANILIST_IDS } from "../src/lib/public-visibility";
import {
  TURSO_EXPECTED_SEARCH_TRIGGERS,
  TURSO_SEARCH_INDEX_TABLES,
  resetTursoCatalogReadinessCacheForTests,
  verifyTursoCatalogReadiness,
} from "../src/lib/turso-catalog-config";
import {
  quoteTursoFts5Phrase,
  searchTursoCatalogAnimes,
} from "../src/lib/turso-catalog-read.server";
import { TursoError } from "../src/lib/turso-errors";
import {
  inspectTursoCatalogSchema,
  verifyTursoCatalogSearchFts5Integrity,
  type TursoSearchFts5IntegrityReport,
} from "../src/lib/turso-schema.server";
import {
  TURSO_STAGING_EXPECTED_HOST_ENV,
  executeTursoStagingQuery,
  pingTursoStaging,
  readTursoStagingConfig,
  requireTursoStagingClient,
  sanitizeTursoStagingErrorMessage,
  validateTursoStagingExpectedHost,
  type TursoStagingCreateClientFn,
  type TursoStagingEnvInput,
  type TursoStagingHostValidationResult,
} from "../src/lib/turso-staging.server";
import type { SlimAnime } from "../src/lib/types";

export type TursoStagingFts5ValidationOutcome =
  | "success"
  | "config_invalid"
  | "connection_failed"
  | "schema_invalid"
  | "trigger_failed"
  | "parity_mismatch"
  | "search_failed"
  | "integrity_failed"
  | "cleanup_failed";

export interface TrackedAliasRecord {
  animeId: string;
  aliasNorm: string;
}

export interface TursoStagingFts5ParityComparison {
  query: string;
  limit: number;
  legacyCount: number;
  fts5Count: number;
  missingInFts5: string[];
  extraInFts5: string[];
  orderMatch: boolean;
  payloadMatch: boolean;
  ok: boolean;
}

export interface TursoStagingFts5CleanupReport {
  attempted: boolean;
  attempts?: number;
  ok: boolean;
  deletedAliases: number;
  deletedEpisodes: number;
  deletedAnimes: number;
  deletedFtsRows: number;
  residualCounts: {
    catalog_anime: number;
    anime_alias: number;
    catalog_episode: number;
    catalog_anime_fts: number;
  };
  timeoutOccurred?: boolean;
  warnings?: string[];
  errors: string[];
}

export interface TursoStagingFts5ValidationReport {
  ok: boolean;
  outcome: TursoStagingFts5ValidationOutcome;
  runTag: string;
  validatedAt: string;
  maskedHostname: string | null;
  hostValidation: TursoStagingHostValidationResult;
  schemaVersion: number | null;
  preIntegrity: TursoSearchFts5IntegrityReport | null;
  postIntegrity: TursoSearchFts5IntegrityReport | null;
  triggersVerified: string[];
  parityChecks: TursoStagingFts5ParityComparison[];
  edgeChecksPassed: string[];
  bypassCacheVerified: boolean;
  cleanup: TursoStagingFts5CleanupReport;
  errorMessage?: string;
}

export type ValidationStageHook =
  | "after_collision_check"
  | "after_anime_insert"
  | "after_alias_insert"
  | "after_parity";

export interface RunTursoStagingFts5ValidationOptions {
  envOverride?: TursoStagingEnvInput;
  clientOverride?: Client | null;
  createClientOverride?: TursoStagingCreateClientFn;
  timeoutMs?: number;
  timeoutSettleMs?: number;
  cleanupRetryDelayMs?: number;
  runTagOverride?: string;
  logger?: {
    log?: (msg: string) => void;
    error?: (msg: string) => void;
  };
  onStageForTest?: (stage: ValidationStageHook) => void | Promise<void>;
}

interface SecretContext {
  url?: string;
  authToken?: string;
  expectedHost?: string;
}

function escapeSqlLike(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

function sanitizeText(input: unknown, secrets: SecretContext): string {
  return sanitizeTursoStagingErrorMessage(input, secrets).errorMessage;
}

function createSpyClient(
  baseClient: Client,
  options?: { allowClose?: boolean },
): {
  client: Client;
  executedSqls: string[];
} {
  const executedSqls: string[] = [];
  const spy = {
    get protocol() {
      return baseClient.protocol;
    },
    get closed() {
      return baseClient.closed;
    },
    async execute(stmt: InStatement | string, args?: InArgs): Promise<ResultSet> {
      const sql = typeof stmt === "string" ? stmt : stmt.sql;
      executedSqls.push(sql);
      if (typeof stmt === "string") {
        return baseClient.execute({ sql: stmt, args: args ?? [] });
      }
      return baseClient.execute(stmt);
    },
    async batch(
      stmts: ReadonlyArray<InStatement | string>,
      mode?: "write" | "read" | "deferred",
    ): Promise<ResultSet[]> {
      for (const s of stmts) {
        executedSqls.push(typeof s === "string" ? s : s.sql);
      }
      return baseClient.batch(
        stmts.map((s) => (typeof s === "string" ? { sql: s, args: [] } : s)),
        mode,
      );
    },
    close(): void {
      if (options?.allowClose) {
        baseClient.close();
      }
    },
    reconnect(): void {
      if (typeof baseClient.reconnect === "function") {
        baseClient.reconnect();
      }
    },
  };
  return {
    client: spy as unknown as Client,
    executedSqls,
  };
}

export function compareBidirectionalParity(
  query: string,
  limit: number,
  legacyResults: ReadonlyArray<SlimAnime>,
  fts5Results: ReadonlyArray<SlimAnime>,
): TursoStagingFts5ParityComparison {
  const legacyIds = legacyResults.map((a) => a.id);
  const fts5Ids = fts5Results.map((a) => a.id);
  const legacyIdSet = new Set(legacyIds);
  const fts5IdSet = new Set(fts5Ids);

  const missingInFts5 = legacyIds.filter((id) => !fts5IdSet.has(id));
  const extraInFts5 = fts5Ids.filter((id) => !legacyIdSet.has(id));
  const orderMatch = isDeepStrictEqual(legacyIds, fts5Ids);
  const payloadMatch = isDeepStrictEqual(legacyResults, fts5Results);

  return {
    query,
    limit,
    legacyCount: legacyIds.length,
    fts5Count: fts5Ids.length,
    missingInFts5,
    extraInFts5,
    orderMatch,
    payloadMatch,
    ok:
      missingInFts5.length === 0 &&
      extraInFts5.length === 0 &&
      orderMatch &&
      payloadMatch,
  };
}

class StagingValidationStepError extends Error {
  public readonly outcome: TursoStagingFts5ValidationOutcome;
  constructor(outcome: TursoStagingFts5ValidationOutcome, message: string) {
    super(message);
    this.name = "StagingValidationStepError";
    this.outcome = outcome;
  }
}

function assertCondition(
  condition: unknown,
  outcome: TursoStagingFts5ValidationOutcome,
  message: string,
): asserts condition {
  if (!condition) {
    throw new StagingValidationStepError(outcome, message);
  }
}

function buildCombinedTextSqlSelect(): string {
  return `SELECT "anime_id", "combined_text" FROM "catalog_anime_fts" WHERE "anime_id" = ?`;
}

function chunkItems<T>(items: readonly T[], size = 100): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

function writeGitHubStepSummary(report: TursoStagingFts5ValidationReport): void {
  const summaryPath =
    typeof process !== "undefined" ? process.env.GITHUB_STEP_SUMMARY?.trim() : undefined;
  if (!summaryPath) return;

  const lines: string[] = [
    "## Turso Staging FTS5 Functional Validation (Phase 2.4)",
    "",
    `- **Outcome**: \`${report.outcome}\` (\`ok=${String(report.ok)}\`)`,
    `- **Run Tag**: \`${report.runTag}\``,
    `- **Masked Host**: \`${report.maskedHostname ?? "n/a"}\` (reason=\`${report.hostValidation.reason}\`)`,
    `- **Schema Version**: \`${report.schemaVersion ?? "n/a"}\``,
    `- **Triggers Verified**: ${report.triggersVerified.length}/6`,
    `- **Parity Checks Passed**: ${report.parityChecks.filter((p) => p.ok).length}/${report.parityChecks.length}`,
    `- **Bypass Cache Verified**: \`${String(report.bypassCacheVerified)}\``,
    `- **Cleanup OK**: \`${String(report.cleanup.ok)}\` (residuals=${JSON.stringify(report.cleanup.residualCounts)})`,
  ];

  if (report.preIntegrity) {
    lines.push(
      `- **Pre-Write Integrity**: \`ok=${String(report.preIntegrity.ok)}\`, internal=\`${String(report.preIntegrity.internalIntegrityOk)}\`, anime=${report.preIntegrity.animeCount}, fts=${report.preIntegrity.ftsCount}, orphans=${report.preIntegrity.orphanCount}, stale=${report.preIntegrity.staleCount}, dup=${report.preIntegrity.duplicateCount}`,
    );
  }
  if (report.postIntegrity) {
    lines.push(
      `- **Post-Cleanup Integrity**: \`ok=${String(report.postIntegrity.ok)}\`, internal=\`${String(report.postIntegrity.internalIntegrityOk)}\`, anime=${report.postIntegrity.animeCount}, fts=${report.postIntegrity.ftsCount}, orphans=${report.postIntegrity.orphanCount}, stale=${report.postIntegrity.staleCount}, dup=${report.postIntegrity.duplicateCount}`,
    );
  }
  if (report.errorMessage) {
    lines.push("", `### Error`, "", `\`${report.errorMessage}\``);
  }

  try {
    appendFileSync(summaryPath, `${lines.join("\n")}\n`, "utf8");
  } catch (err) {
    console.warn(
      "[turso:staging:fts5] Failed to write GITHUB_STEP_SUMMARY:",
      err instanceof Error ? err.message : String(err),
    );
  }
}

export async function runTursoStagingFts5Validation(
  options?: RunTursoStagingFts5ValidationOptions,
): Promise<TursoStagingFts5ValidationReport> {
  const env: TursoStagingEnvInput =
    options?.envOverride ??
    (typeof process !== "undefined" ? (process.env as TursoStagingEnvInput) : {});
  const secrets: SecretContext = {
    url: env.TURSO_DATABASE_URL_STAGING?.trim(),
    authToken: env.TURSO_AUTH_TOKEN_STAGING?.trim(),
    expectedHost: env[TURSO_STAGING_EXPECTED_HOST_ENV]?.trim(),
  };

  const log = (msg: string) => {
    const clean = sanitizeText(msg, secrets);
    if (options?.logger?.log) options.logger.log(clean);
    else console.log(clean);
  };
  const logErr = (msg: string) => {
    const clean = sanitizeText(msg, secrets);
    if (options?.logger?.error) options.logger.error(clean);
    else console.error(clean);
  };

  const rawOverrideTag = options?.runTagOverride?.trim();
  const runTag =
    rawOverrideTag ||
    `fts5_test_${Date.now()}_${randomBytes(4).toString("hex")}`;
  const isSafeRunTag = /^fts5_test_[a-z0-9_]{4,80}$/.test(runTag);

  const emptyCleanup: TursoStagingFts5CleanupReport = {
    attempted: false,
    attempts: 0,
    ok: true,
    deletedAliases: 0,
    deletedEpisodes: 0,
    deletedAnimes: 0,
    deletedFtsRows: 0,
    residualCounts: {
      catalog_anime: 0,
      anime_alias: 0,
      catalog_episode: 0,
      catalog_anime_fts: 0,
    },
    errors: [],
  };

  // 1. Strict configuration, runTag & exact hostname guard BEFORE any DB connection or write
  const cfg = readTursoStagingConfig(env);
  const hostValidation = validateTursoStagingExpectedHost(
    cfg.url,
    env[TURSO_STAGING_EXPECTED_HOST_ENV],
    {
      forbiddenUrls: [
        env.TURSO_CATALOG_DATABASE_URL,
        env.TURSO_DATABASE_URL,
      ],
    },
  );

  if (!isSafeRunTag || !cfg.configured || !hostValidation.ok) {
    const message = !isSafeRunTag
      ? `[turso:staging:fts5] Invalid runTag "${runTag}". Expected pattern /^fts5_test_[a-z0-9_]{4,80}$/. Aborted before DB connection.`
      : !cfg.configured
        ? `[turso:staging:fts5] Staging config invalid (${cfg.reason}). Production fallback disabled.`
        : `[turso:staging:fts5] Host verification rejected (${hostValidation.reason}): ${hostValidation.errorMessage ?? "mismatch"}`;
    const safeMsg = sanitizeText(message, secrets);
    logErr(safeMsg);
    const report: TursoStagingFts5ValidationReport = {
      ok: false,
      outcome: "config_invalid",
      runTag,
      validatedAt: new Date().toISOString(),
      maskedHostname: cfg.maskedHostname ?? hostValidation.actualHostnameMasked,
      hostValidation,
      schemaVersion: null,
      preIntegrity: null,
      postIntegrity: null,
      triggersVerified: [],
      parityChecks: [],
      edgeChecksPassed: [],
      bypassCacheVerified: false,
      cleanup: emptyCleanup,
      errorMessage: safeMsg,
    };
    writeGitHubStepSummary(report);
    return report;
  }

  log(
    `[turso:staging:fts5] Starting runTag=${runTag} host=${cfg.maskedHostname ?? "unknown"} expectedHostVerified=true`,
  );

  const hasClientOverride = Boolean(options?.clientOverride);
  const ownedClient = hasClientOverride
    ? null
    : requireTursoStagingClient({
        envOverride: env,
        createClientOverride: options?.createClientOverride,
        connectionProfile: "staging",
        timeoutMs: options?.timeoutMs,
      });
  const baseClient = options?.clientOverride ?? ownedClient!;
  const { client: spyClient, executedSqls } = createSpyClient(baseClient, {
    allowClose: false,
  });

  const queryOpts = {
    clientOverride: spyClient,
    envOverride: env,
    connectionProfile: "staging" as const,
    timeoutMs: options?.timeoutMs,
  };

  try {

  // 2. Connectivity & Ping
  const ping = await pingTursoStaging(queryOpts);
  if (!ping.ok || ping.selectResult !== 1) {
    const safeMsg = sanitizeText(
      `[turso:staging:fts5] Staging ping/SELECT 1 failed (${ping.status}): ${ping.errorMessage ?? "unknown"}`,
      secrets,
    );
    logErr(safeMsg);
    const report: TursoStagingFts5ValidationReport = {
      ok: false,
      outcome: "connection_failed",
      runTag,
      validatedAt: new Date().toISOString(),
      maskedHostname: cfg.maskedHostname ?? null,
      hostValidation,
      schemaVersion: null,
      preIntegrity: null,
      postIntegrity: null,
      triggersVerified: [],
      parityChecks: [],
      edgeChecksPassed: [],
      bypassCacheVerified: false,
      cleanup: emptyCleanup,
      errorMessage: safeMsg,
    };
    writeGitHubStepSummary(report);
    return report;
  }

  // 3. Schema inspection + Readiness (both fts5_hybrid & legacy, bypassCache=true)
  resetTursoCatalogReadinessCacheForTests();
  const [schema, hybridReadiness, legacyReadiness] = await Promise.all([
    inspectTursoCatalogSchema({
      ...queryOpts,
      searchModeOverride: "fts5_hybrid",
    }),
    verifyTursoCatalogReadiness({
      ...queryOpts,
      searchModeOverride: "fts5_hybrid",
      bypassCache: true,
    }),
    verifyTursoCatalogReadiness({
      ...queryOpts,
      searchModeOverride: "legacy",
      bypassCache: true,
    }),
  ]);

  const missingSearchTables = schema.missingSearchTables;
  const missingTriggers = schema.missingTriggers;
  const invalidSearchTables = schema.invalidSearchTables ?? [];
  const invalidTriggers = schema.invalidTriggers ?? [];
  const readinessInvalidTables = hybridReadiness.invalidSearchTables ?? [];
  const readinessInvalidTriggers = hybridReadiness.invalidTriggers ?? [];
  const allTriggersPresent = TURSO_EXPECTED_SEARCH_TRIGGERS.every((t) =>
    schema.existingTriggers.includes(t),
  );
  const allSearchTablesPresent = TURSO_SEARCH_INDEX_TABLES.every((t) =>
    schema.existingTables.includes(t),
  );

  if (
    !schema.schemaValid ||
    schema.currentVersion < 4 ||
    !allSearchTablesPresent ||
    !allTriggersPresent ||
    invalidSearchTables.length > 0 ||
    invalidTriggers.length > 0 ||
    readinessInvalidTables.length > 0 ||
    readinessInvalidTriggers.length > 0 ||
    !hybridReadiness.ready ||
    !legacyReadiness.ready
  ) {
    const safeMsg = sanitizeText(
      `[turso:staging:fts5] Schema or readiness invalid (v=${schema.currentVersion}, schemaValid=${String(schema.schemaValid)}, hybridReady=${String(hybridReadiness.ready)}, legacyReady=${String(legacyReadiness.ready)}, missingSearchTables=${missingSearchTables.join(",")}, invalidSearchTables=${invalidSearchTables.join(",")}, missingTriggers=${missingTriggers.join(",")}, invalidTriggers=${invalidTriggers.join(",")})`,
      secrets,
    );
    logErr(safeMsg);
    const report: TursoStagingFts5ValidationReport = {
      ok: false,
      outcome: "schema_invalid",
      runTag,
      validatedAt: new Date().toISOString(),
      maskedHostname: cfg.maskedHostname ?? null,
      hostValidation,
      schemaVersion: schema.currentVersion,
      preIntegrity: null,
      postIntegrity: null,
      triggersVerified: [],
      parityChecks: [],
      edgeChecksPassed: [],
      bypassCacheVerified: false,
      cleanup: emptyCleanup,
      errorMessage: safeMsg,
    };
    writeGitHubStepSummary(report);
    return report;
  }

  // 4. Pre-write FTS5 integrity check (all 3 dimensions + SQLite internal integrity-check)
  let preIntegrity: TursoSearchFts5IntegrityReport;
  try {
    preIntegrity = await verifyTursoCatalogSearchFts5Integrity(queryOpts);
  } catch (err) {
    const safeMsg = sanitizeText(
      `[turso:staging:fts5] Pre-write integrity check threw: ${err instanceof Error ? err.message : String(err)}`,
      secrets,
    );
    logErr(safeMsg);
    const report: TursoStagingFts5ValidationReport = {
      ok: false,
      outcome: "integrity_failed",
      runTag,
      validatedAt: new Date().toISOString(),
      maskedHostname: cfg.maskedHostname ?? null,
      hostValidation,
      schemaVersion: schema.currentVersion,
      preIntegrity: null,
      postIntegrity: null,
      triggersVerified: [],
      parityChecks: [],
      edgeChecksPassed: [],
      bypassCacheVerified: false,
      cleanup: emptyCleanup,
      errorMessage: safeMsg,
    };
    writeGitHubStepSummary(report);
    return report;
  }

  if (
    !preIntegrity.ok ||
    !preIntegrity.internalIntegrityOk ||
    preIntegrity.duplicateCount !== 0 ||
    preIntegrity.missingCount !== 0 ||
    preIntegrity.orphanCount !== 0 ||
    preIntegrity.staleCount !== 0
  ) {
    const safeMsg = sanitizeText(
      `[turso:staging:fts5] Pre-write integrity failed before writes: internalOk=${String(preIntegrity.internalIntegrityOk)}, missing=${preIntegrity.missingCount}, orphan=${preIntegrity.orphanCount}, stale=${preIntegrity.staleCount}, duplicate=${preIntegrity.duplicateCount}`,
      secrets,
    );
    logErr(safeMsg);
    const report: TursoStagingFts5ValidationReport = {
      ok: false,
      outcome: "integrity_failed",
      runTag,
      validatedAt: new Date().toISOString(),
      maskedHostname: cfg.maskedHostname ?? null,
      hostValidation,
      schemaVersion: schema.currentVersion,
      preIntegrity,
      postIntegrity: null,
      triggersVerified: [],
      parityChecks: [],
      edgeChecksPassed: [],
      bypassCacheVerified: false,
      cleanup: emptyCleanup,
      errorMessage: safeMsg,
    };
    writeGitHubStepSummary(report);
    return report;
  }

  // 5. Pre-write collision checks for runTag across all 4 tables (escaped LIKE)
  const runTagPattern = `%${escapeSqlLike(runTag)}%`;
  const [colAnimeRes, colAliasRes, colEpRes, colFtsRes] = await Promise.all([
    executeTursoStagingQuery(
      `SELECT COUNT(*) AS total FROM "catalog_anime" WHERE "id" LIKE ? ESCAPE '\\' OR "title" LIKE ? ESCAPE '\\' OR "search_blob" LIKE ? ESCAPE '\\'`,
      [runTagPattern, runTagPattern, runTagPattern],
      queryOpts,
    ),
    executeTursoStagingQuery(
      `SELECT COUNT(*) AS total FROM "anime_alias" WHERE "anime_id" LIKE ? ESCAPE '\\' OR "alias" LIKE ? ESCAPE '\\' OR "alias_norm" LIKE ? ESCAPE '\\'`,
      [runTagPattern, runTagPattern, runTagPattern],
      queryOpts,
    ),
    executeTursoStagingQuery(
      `SELECT COUNT(*) AS total FROM "catalog_episode" WHERE "id" LIKE ? ESCAPE '\\' OR "animeId" LIKE ? ESCAPE '\\'`,
      [runTagPattern, runTagPattern],
      queryOpts,
    ),
    executeTursoStagingQuery(
      `SELECT COUNT(*) AS total FROM "catalog_anime_fts" WHERE "anime_id" LIKE ? ESCAPE '\\' OR "combined_text" LIKE ? ESCAPE '\\'`,
      [runTagPattern, runTagPattern],
      queryOpts,
    ),
  ]);

  const toCount = (res: ResultSet) =>
    Number((res.rows[0] as Record<string, unknown> | undefined)?.total ?? 0) || 0;
  const collisions = {
    catalog_anime: toCount(colAnimeRes),
    anime_alias: toCount(colAliasRes),
    catalog_episode: toCount(colEpRes),
    catalog_anime_fts: toCount(colFtsRes),
  };
  if (
    collisions.catalog_anime > 0 ||
    collisions.anime_alias > 0 ||
    collisions.catalog_episode > 0 ||
    collisions.catalog_anime_fts > 0
  ) {
    const safeMsg = `[turso:staging:fts5] Pre-write collision check failed for runTag=${runTag}: ${JSON.stringify(collisions)}`;
    logErr(safeMsg);
    const report: TursoStagingFts5ValidationReport = {
      ok: false,
      outcome: "integrity_failed",
      runTag,
      validatedAt: new Date().toISOString(),
      maskedHostname: cfg.maskedHostname ?? null,
      hostValidation,
      schemaVersion: schema.currentVersion,
      preIntegrity,
      postIntegrity: null,
      triggersVerified: [],
      parityChecks: [],
      edgeChecksPassed: [],
      bypassCacheVerified: false,
      cleanup: emptyCleanup,
      errorMessage: safeMsg,
    };
    writeGitHubStepSummary(report);
    return report;
  }

  await options?.onStageForTest?.("after_collision_check");

  // Tracked cleanup ledger (every record MUST be registered BEFORE writing!)
  const trackedAnimeIdSet = new Set<string>();
  const trackedEpisodeIdSet = new Set<string>();
  const trackedAliasMap = new Map<string, TrackedAliasRecord>();

  const registerAnimeId = (id: string): void => {
    trackedAnimeIdSet.add(id);
  };
  const registerEpisodeId = (id: string): void => {
    trackedEpisodeIdSet.add(id);
  };
  const registerAliasPair = (animeId: string, aliasNorm: string): void => {
    trackedAliasMap.set(`${animeId}\u0000${aliasNorm}`, { animeId, aliasNorm });
  };

  let writeTimeoutOccurred = false;

  async function executeTrackedWrite(
    sql: string,
    args: InArgs = [],
  ): Promise<ResultSet> {
    try {
      return await executeTursoStagingQuery(sql, args, queryOpts);
    } catch (err) {
      if (
        err instanceof TursoError &&
        (err.code === "timeout" || err.code === "TIMEOUT")
      ) {
        writeTimeoutOccurred = true;
      }
      throw err;
    }
  }

  async function insertAnimeTracked(row: {
    id: string;
    title: string;
    anilistId?: number | null;
    titleRomaji?: string | null;
    titleEnglish?: string | null;
    titleNative?: string | null;
    titleNorm?: string | null;
    searchBlob?: string | null;
    hidden?: number;
    archivedAt?: string | null;
    countryOfOrigin?: string | null;
    duplicateOfId?: string | null;
    popularity?: number | null;
    updatedAt?: string | null;
  }): Promise<void> {
    registerAnimeId(row.id);
    await executeTrackedWrite(
      `INSERT INTO "catalog_anime" (
        "id", "title", "anilistId", "titleRomaji", "titleEnglish", "titleNative",
        "title_norm", "search_blob", "hidden", "archived_at",
        "country_of_origin", "duplicate_of_id", "popularity", "genres", "updatedAt"
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '["Action","Fantasy"]', ?)`,
      [
        row.id,
        row.title,
        row.anilistId ?? null,
        row.titleRomaji ?? null,
        row.titleEnglish ?? null,
        row.titleNative ?? null,
        row.titleNorm ?? null,
        row.searchBlob ?? null,
        row.hidden ?? 0,
        row.archivedAt ?? null,
        row.countryOfOrigin ?? "JP",
        row.duplicateOfId ?? null,
        row.popularity ?? null,
        row.updatedAt ?? "2026-03-01T10:00:00.000Z",
      ],
    );
  }

  async function insertAliasIndividually(
    animeId: string,
    alias: string,
    aliasNorm: string,
  ): Promise<void> {
    registerAnimeId(animeId);
    registerAliasPair(animeId, aliasNorm);
    await executeTrackedWrite(
      `INSERT INTO "anime_alias" ("anime_id", "alias", "alias_norm") VALUES (?, ?, ?)`,
      [animeId, alias, aliasNorm],
    );
  }

  async function updateAliasTracked(
    from: TrackedAliasRecord,
    to: { animeId: string; alias: string; aliasNorm: string },
  ): Promise<void> {
    registerAliasPair(from.animeId, from.aliasNorm);
    registerAliasPair(to.animeId, to.aliasNorm);
    registerAnimeId(to.animeId);
    await executeTrackedWrite(
      `UPDATE "anime_alias"
       SET "anime_id" = ?, "alias" = ?, "alias_norm" = ?
       WHERE "anime_id" = ? AND "alias_norm" = ?`,
      [to.animeId, to.alias, to.aliasNorm, from.animeId, from.aliasNorm],
    );
  }

  async function insertEpisodeTracked(ep: {
    id: string;
    animeId: string;
    seasonNumber?: number;
    number?: number;
    title?: string;
    audio?: "sub" | "dub";
    published?: number;
  }): Promise<void> {
    registerAnimeId(ep.animeId);
    registerEpisodeId(ep.id);
    await executeTrackedWrite(
      `INSERT INTO "catalog_episode" (
        "id", "animeId", "seasonNumber", "number", "title", "audio", "published"
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        ep.id,
        ep.animeId,
        ep.seasonNumber ?? 1,
        ep.number ?? 1,
        ep.title ?? "Ep 1",
        ep.audio ?? "sub",
        ep.published ?? 1,
      ],
    );
  }

  async function inspectFtsRowsForAnime(
    animeId: string,
  ): Promise<Array<{ animeId: string; combinedText: string }>> {
    const res = await executeTursoStagingQuery(
      buildCombinedTextSqlSelect(),
      [animeId],
      queryOpts,
    );
    return res.rows.map((r) => {
      const rec = r as Record<string, unknown>;
      return {
        animeId: String(rec.anime_id ?? ""),
        combinedText: String(rec.combined_text ?? ""),
      };
    });
  }

  const triggersVerified: string[] = [];
  const parityChecks: TursoStagingFts5ParityComparison[] = [];
  const edgeChecksPassed: string[] = [];
  let bypassCacheVerified = false;
  let primaryOutcome: TursoStagingFts5ValidationOutcome | null = null;
  let primaryErrorMessage: string | undefined;

  const cleanup: TursoStagingFts5CleanupReport = {
    attempted: false,
    attempts: 0,
    ok: true,
    deletedAliases: 0,
    deletedEpisodes: 0,
    deletedAnimes: 0,
    deletedFtsRows: 0,
    residualCounts: {
      catalog_anime: 0,
      anime_alias: 0,
      catalog_episode: 0,
      catalog_anime_fts: 0,
    },
    warnings: [],
    errors: [],
  };

  const runResilientCleanup = async (): Promise<void> => {
    cleanup.attempted = true;
    cleanup.timeoutOccurred = writeTimeoutOccurred;
    cleanup.warnings = cleanup.warnings ?? [];
    const animeIds = Array.from(trackedAnimeIdSet);
    const episodeIds = Array.from(trackedEpisodeIdSet);
    const aliasRecords = Array.from(trackedAliasMap.values());

    if (writeTimeoutOccurred) {
      const settleMs =
        options?.timeoutSettleMs ?? (options?.clientOverride ? 0 : 1_500);
      cleanup.warnings.push(
        `Write timeout detected; late remote Hrana HTTP writes may settle after client timeout (settleMs=${settleMs}, multiPass=2).`,
      );
      if (settleMs > 0) {
        await new Promise((resolveTimer) => setTimeout(resolveTimer, settleMs));
      }
    }

    const retryDelayMs =
      options?.cleanupRetryDelayMs ?? (options?.clientOverride ? 0 : 250);

    for (let pass = 1; pass <= 2; pass += 1) {
      cleanup.attempts = pass;
      let passOk = true;
      const passErrors: string[] = [];

      // 1. Delete anime_alias: individual tracked pairs, tracked animeIds, and runTag pattern
      for (const rec of aliasRecords) {
        try {
          const res = await executeTursoStagingQuery(
            `DELETE FROM "anime_alias" WHERE "anime_id" = ? AND "alias_norm" = ?`,
            [rec.animeId, rec.aliasNorm],
            queryOpts,
          );
          cleanup.deletedAliases += res.rowsAffected ?? 0;
        } catch (err) {
          passOk = false;
          passErrors.push(
            sanitizeText(
              `alias(${rec.animeId}/${rec.aliasNorm}): ${err instanceof Error ? err.message : String(err)}`,
              secrets,
            ),
          );
        }
      }

      for (const chunk of chunkItems(animeIds, 100)) {
        const placeholders = chunk.map(() => "?").join(", ");
        try {
          const res = await executeTursoStagingQuery(
            `DELETE FROM "anime_alias" WHERE "anime_id" IN (${placeholders})`,
            chunk,
            queryOpts,
          );
          cleanup.deletedAliases += res.rowsAffected ?? 0;
        } catch (err) {
          passOk = false;
          passErrors.push(
            sanitizeText(
              `alias_chunk: ${err instanceof Error ? err.message : String(err)}`,
              secrets,
            ),
          );
        }
      }

      try {
        const res = await executeTursoStagingQuery(
          `DELETE FROM "anime_alias"
           WHERE "anime_id" LIKE ? ESCAPE '\\'
              OR "alias" LIKE ? ESCAPE '\\'
              OR "alias_norm" LIKE ? ESCAPE '\\'`,
          [runTagPattern, runTagPattern, runTagPattern],
          queryOpts,
        );
        cleanup.deletedAliases += res.rowsAffected ?? 0;
      } catch (err) {
        passOk = false;
        passErrors.push(
          sanitizeText(
            `alias_runTag: ${err instanceof Error ? err.message : String(err)}`,
            secrets,
          ),
        );
      }

      // 2. Delete catalog_episode: tracked episodeIds, tracked animeIds, and runTag pattern
      for (const chunk of chunkItems(episodeIds, 100)) {
        const placeholders = chunk.map(() => "?").join(", ");
        try {
          const res = await executeTursoStagingQuery(
            `DELETE FROM "catalog_episode" WHERE "id" IN (${placeholders})`,
            chunk,
            queryOpts,
          );
          cleanup.deletedEpisodes += res.rowsAffected ?? 0;
        } catch (err) {
          passOk = false;
          passErrors.push(
            sanitizeText(
              `episode_chunk: ${err instanceof Error ? err.message : String(err)}`,
              secrets,
            ),
          );
        }
      }

      for (const chunk of chunkItems(animeIds, 100)) {
        const placeholders = chunk.map(() => "?").join(", ");
        try {
          const res = await executeTursoStagingQuery(
            `DELETE FROM "catalog_episode" WHERE "animeId" IN (${placeholders})`,
            chunk,
            queryOpts,
          );
          cleanup.deletedEpisodes += res.rowsAffected ?? 0;
        } catch (err) {
          passOk = false;
          passErrors.push(
            sanitizeText(
              `episode_anime_chunk: ${err instanceof Error ? err.message : String(err)}`,
              secrets,
            ),
          );
        }
      }

      try {
        const res = await executeTursoStagingQuery(
          `DELETE FROM "catalog_episode"
           WHERE "id" LIKE ? ESCAPE '\\'
              OR "animeId" LIKE ? ESCAPE '\\'`,
          [runTagPattern, runTagPattern],
          queryOpts,
        );
        cleanup.deletedEpisodes += res.rowsAffected ?? 0;
      } catch (err) {
        passOk = false;
        passErrors.push(
          sanitizeText(
            `episode_runTag: ${err instanceof Error ? err.message : String(err)}`,
            secrets,
          ),
        );
      }

      // 3. Delete catalog_anime: tracked animeIds + runTag pattern
      for (const chunk of chunkItems(animeIds, 100)) {
        const placeholders = chunk.map(() => "?").join(", ");
        try {
          const res = await executeTursoStagingQuery(
            `DELETE FROM "catalog_anime" WHERE "id" IN (${placeholders})`,
            chunk,
            queryOpts,
          );
          cleanup.deletedAnimes += res.rowsAffected ?? 0;
        } catch (err) {
          passOk = false;
          passErrors.push(
            sanitizeText(
              `anime_chunk: ${err instanceof Error ? err.message : String(err)}`,
              secrets,
            ),
          );
        }
      }

      try {
        const res = await executeTursoStagingQuery(
          `DELETE FROM "catalog_anime"
           WHERE "id" LIKE ? ESCAPE '\\'
              OR "title" LIKE ? ESCAPE '\\'
              OR "search_blob" LIKE ? ESCAPE '\\'`,
          [runTagPattern, runTagPattern, runTagPattern],
          queryOpts,
        );
        cleanup.deletedAnimes += res.rowsAffected ?? 0;
      } catch (err) {
        passOk = false;
        passErrors.push(
          sanitizeText(
            `anime_runTag: ${err instanceof Error ? err.message : String(err)}`,
            secrets,
          ),
        );
      }

      // 4. Sweep any remaining/partial catalog_anime_fts rows for tracked IDs or runTag
      for (const chunk of chunkItems(animeIds, 100)) {
        const placeholders = chunk.map(() => "?").join(", ");
        try {
          const res = await executeTursoStagingQuery(
            `DELETE FROM "catalog_anime_fts" WHERE "anime_id" IN (${placeholders})`,
            chunk,
            queryOpts,
          );
          cleanup.deletedFtsRows += res.rowsAffected ?? 0;
        } catch (err) {
          passOk = false;
          passErrors.push(
            sanitizeText(
              `fts_chunk: ${err instanceof Error ? err.message : String(err)}`,
              secrets,
            ),
          );
        }
      }

      try {
        const res = await executeTursoStagingQuery(
          `DELETE FROM "catalog_anime_fts"
           WHERE "anime_id" LIKE ? ESCAPE '\\'
              OR "combined_text" LIKE ? ESCAPE '\\'`,
          [runTagPattern, runTagPattern],
          queryOpts,
        );
        cleanup.deletedFtsRows += res.rowsAffected ?? 0;
      } catch (err) {
        passOk = false;
        passErrors.push(
          sanitizeText(
            `fts_runTag: ${err instanceof Error ? err.message : String(err)}`,
            secrets,
          ),
        );
      }

      // 5. Verify zero synthetic residuals across all 4 tables
      try {
        const [remAnime, remAlias, remEp, remFts] = await Promise.all([
          executeTursoStagingQuery(
            `SELECT COUNT(*) AS total FROM "catalog_anime" WHERE "id" LIKE ? ESCAPE '\\' OR "title" LIKE ? ESCAPE '\\' OR "search_blob" LIKE ? ESCAPE '\\'`,
            [runTagPattern, runTagPattern, runTagPattern],
            queryOpts,
          ),
          executeTursoStagingQuery(
            `SELECT COUNT(*) AS total FROM "anime_alias" WHERE "anime_id" LIKE ? ESCAPE '\\' OR "alias" LIKE ? ESCAPE '\\' OR "alias_norm" LIKE ? ESCAPE '\\'`,
            [runTagPattern, runTagPattern, runTagPattern],
            queryOpts,
          ),
          executeTursoStagingQuery(
            `SELECT COUNT(*) AS total FROM "catalog_episode" WHERE "id" LIKE ? ESCAPE '\\' OR "animeId" LIKE ? ESCAPE '\\'`,
            [runTagPattern, runTagPattern],
            queryOpts,
          ),
          executeTursoStagingQuery(
            `SELECT COUNT(*) AS total FROM "catalog_anime_fts" WHERE "anime_id" LIKE ? ESCAPE '\\' OR "combined_text" LIKE ? ESCAPE '\\'`,
            [runTagPattern, runTagPattern],
            queryOpts,
          ),
        ]);
        cleanup.residualCounts = {
          catalog_anime: toCount(remAnime),
          anime_alias: toCount(remAlias),
          catalog_episode: toCount(remEp),
          catalog_anime_fts: toCount(remFts),
        };
        const totalResiduals =
          cleanup.residualCounts.catalog_anime +
          cleanup.residualCounts.anime_alias +
          cleanup.residualCounts.catalog_episode +
          cleanup.residualCounts.catalog_anime_fts;
        if (totalResiduals > 0) {
          passOk = false;
          passErrors.push(
            `Residual synthetic rows still present: ${JSON.stringify(cleanup.residualCounts)}`,
          );
        }
      } catch (err) {
        passOk = false;
        passErrors.push(
          sanitizeText(
            `residual_check: ${err instanceof Error ? err.message : String(err)}`,
            secrets,
          ),
        );
      }

      cleanup.ok = passOk;
      cleanup.errors = passErrors;

      const shouldRetryCleanup = pass === 1 && (writeTimeoutOccurred || !passOk);
      if (!shouldRetryCleanup) {
        break;
      }

      if (!passOk) {
        cleanup.warnings.push(
          `Cleanup pass 1 failed (${passErrors.length} error(s)); retrying selective cleanup pass 2.`,
        );
        if (!writeTimeoutOccurred && retryDelayMs > 0) {
          await new Promise((resolveTimer) => setTimeout(resolveTimer, retryDelayMs));
        }
      }
    }
  };

  try {
    // 6. Pick unused BLOCKED_ANILIST_ID (if available) and clean 2-char token on staging
    const existingBlockedRes = await executeTursoStagingQuery(
      `SELECT "anilistId" FROM "catalog_anime" WHERE "anilistId" IN (${BLOCKED_ANILIST_IDS.map(() => "?").join(", ")})`,
      [...BLOCKED_ANILIST_IDS],
      queryOpts,
    );
    const existingBlockedSet = new Set(
      existingBlockedRes.rows.map((r) =>
        Number((r as Record<string, unknown>).anilistId),
      ),
    );
    const unusedBlockedAnilistId =
      BLOCKED_ANILIST_IDS.find((id) => !existingBlockedSet.has(id)) ?? null;

    let cleanTwoCharToken: string | null = null;
    for (const candidate of ["qz", "qx", "zx", "xj", "kv", "vw", "wz", "jy"]) {
      const existingTwoChar = await searchTursoCatalogAnimes(candidate, 5, {
        ...queryOpts,
        searchModeOverride: "legacy",
        bypassCache: true,
      });
      if (existingTwoChar.length === 0) {
        cleanTwoCharToken = candidate;
        break;
      }
    }

    const supplMatches = await searchTursoCatalogAnimes("𠮷野家", 5, {
      ...queryOpts,
      searchModeOverride: "legacy",
      bypassCache: true,
    });
    const supplAliasProbe = await executeTursoStagingQuery(
      `SELECT COUNT(*) AS total FROM "catalog_anime"
       WHERE "title" LIKE '%𠮷野家%'
          OR "titleRomaji" LIKE '%𠮷野家%'
          OR "titleEnglish" LIKE '%𠮷野家%'
          OR "titleNative" LIKE '%𠮷野家%'
          OR "title_norm" LIKE '%𠮷野家%'
          OR "search_blob" LIKE '%𠮷野家%'`,
      [],
      queryOpts,
    );
    const canTestBareThreeCharSuppl =
      supplMatches.length === 0 && toCount(supplAliasProbe) === 0;

    // =========================================================================
    // 7. Trigger Suite: all 6 triggers + WHEN guard + FTS5 combined_text + scoped idempotency
    // =========================================================================
    const mainId = `${runTag}_main`;
    const secondId = `${runTag}_second`;
    const tempDelId = `${runTag}_temp_del`;

    // 7.1 catalog_anime_fts_ai
    await insertAnimeTracked({
      id: mainId,
      title: `Inicial ${runTag}`,
      titleRomaji: `Romaji Inicial ${runTag}`,
      titleEnglish: `English Inicial ${runTag}`,
      titleNative: `ネイティブ_${runTag}`,
      titleNorm: `inicial ${runTag}`,
      searchBlob: `blob_inicial_${runTag}`,
      popularity: 100,
    });
    await options?.onStageForTest?.("after_anime_insert");

    let mainFts = await inspectFtsRowsForAnime(mainId);
    assertCondition(
      mainFts.length === 1 &&
        mainFts[0].combinedText.includes(`blob_inicial_${runTag}`) &&
        mainFts[0].combinedText.includes(`ネイティブ_${runTag}`),
      "trigger_failed",
      `catalog_anime_fts_ai failed for ${mainId}`,
    );
    triggersVerified.push("catalog_anime_fts_ai");

    // 7.2 catalog_anime_fts_au (first non-indexed update via WHEN guard, then indexed update)
    const beforeNonIndexedText = mainFts[0].combinedText;
    await executeTrackedWrite(
      `UPDATE "catalog_anime" SET "popularity" = ? WHERE "id" = ?`,
      [999, mainId],
    );
    mainFts = await inspectFtsRowsForAnime(mainId);
    assertCondition(
      mainFts.length === 1 && mainFts[0].combinedText === beforeNonIndexedText,
      "trigger_failed",
      `catalog_anime_fts_au WHEN guard failed on non-indexed column update`,
    );

    await executeTrackedWrite(
      `UPDATE "catalog_anime"
       SET "title" = ?,
           "titleRomaji" = ?,
           "titleEnglish" = ?,
           "titleNative" = ?,
           "title_norm" = ?,
           "search_blob" = ?
       WHERE "id" = ?`,
      [
        `Re:Zero [${runTag}]`,
        `Re:Zero [${runTag}]`,
        `Steins;Gate ${runTag}`,
        `進撃の巨人_${runTag}`,
        `re:zero [${runTag}]`,
        `re:zero [${runTag}] steins;gate ${runTag} 進撃の巨人_${runTag} frieren leveling ${runTag}${cleanTwoCharToken ? ` ${cleanTwoCharToken}` : ""}`,
        mainId,
      ],
    );
    mainFts = await inspectFtsRowsForAnime(mainId);
    assertCondition(
      mainFts.length === 1 &&
        !mainFts[0].combinedText.includes(`blob_inicial_${runTag}`) &&
        mainFts[0].combinedText.includes(`Steins;Gate ${runTag}`) &&
        mainFts[0].combinedText.includes(`進撃の巨人_${runTag}`),
      "trigger_failed",
      `catalog_anime_fts_au failed to update indexed columns for ${mainId}`,
    );
    triggersVerified.push("catalog_anime_fts_au");

    // 7.3 anime_alias_fts_ai (individual inserts)
    const aliasAlfaNorm = `alias_alfa_${runTag}`;
    const aliasBetaNorm = `alias_beta_${runTag}`;
    const aliasGamaNorm = `alias_gama_${runTag}`;

    await insertAliasIndividually(mainId, `AliasAlfa ${runTag}`, aliasAlfaNorm);
    await insertAliasIndividually(mainId, `AliasBeta ${runTag}`, aliasBetaNorm);
    await insertAliasIndividually(mainId, `AliasGama ${runTag}`, aliasGamaNorm);
    await options?.onStageForTest?.("after_alias_insert");

    mainFts = await inspectFtsRowsForAnime(mainId);
    assertCondition(
      mainFts.length === 1 &&
        mainFts[0].combinedText.includes(aliasAlfaNorm) &&
        mainFts[0].combinedText.includes(aliasBetaNorm) &&
        mainFts[0].combinedText.includes(aliasGamaNorm),
      "trigger_failed",
      `anime_alias_fts_ai failed to consolidate all 3 individual aliases into ${mainId}`,
    );
    triggersVerified.push("anime_alias_fts_ai");

    // 7.4 anime_alias_fts_au (text update + anime_id rebind)
    await insertAnimeTracked({
      id: secondId,
      title: `Second Target ${runTag}`,
      titleRomaji: `Second Target ${runTag}`,
      titleNorm: `second target ${runTag}`,
      searchBlob: `second target ${runTag}`,
    });

    const aliasBetaUpdatedNorm = `alias_beta_renovado_${runTag}`;
    await updateAliasTracked(
      { animeId: mainId, aliasNorm: aliasBetaNorm },
      {
        animeId: mainId,
        alias: `AliasBeta Renovado ${runTag}`,
        aliasNorm: aliasBetaUpdatedNorm,
      },
    );

    mainFts = await inspectFtsRowsForAnime(mainId);
    assertCondition(
      mainFts.length === 1 &&
        mainFts[0].combinedText.includes(aliasBetaUpdatedNorm) &&
        !mainFts[0].combinedText.includes(`${aliasBetaNorm}\n`),
      "trigger_failed",
      `anime_alias_fts_au failed on alias text update`,
    );

    // Rebind AliasGama from mainId -> secondId
    await updateAliasTracked(
      { animeId: mainId, aliasNorm: aliasGamaNorm },
      {
        animeId: secondId,
        alias: `AliasGama ${runTag}`,
        aliasNorm: aliasGamaNorm,
      },
    );

    mainFts = await inspectFtsRowsForAnime(mainId);
    const secondFts = await inspectFtsRowsForAnime(secondId);
    assertCondition(
      mainFts.length === 1 &&
        !mainFts[0].combinedText.includes(aliasGamaNorm) &&
        secondFts.length === 1 &&
        secondFts[0].combinedText.includes(aliasGamaNorm),
      "trigger_failed",
      `anime_alias_fts_au failed on anime_id rebind (${mainId} -> ${secondId})`,
    );
    triggersVerified.push("anime_alias_fts_au");

    // 7.5 anime_alias_fts_ad
    await executeTrackedWrite(
      `DELETE FROM "anime_alias" WHERE "anime_id" = ? AND "alias_norm" = ?`,
      [mainId, aliasAlfaNorm],
    );
    mainFts = await inspectFtsRowsForAnime(mainId);
    assertCondition(
      mainFts.length === 1 &&
        !mainFts[0].combinedText.includes(aliasAlfaNorm) &&
        mainFts[0].combinedText.includes(aliasBetaUpdatedNorm),
      "trigger_failed",
      `anime_alias_fts_ad failed to remove deleted alias from ${mainId}`,
    );
    triggersVerified.push("anime_alias_fts_ad");

    // 7.6 catalog_anime_fts_ad
    await insertAnimeTracked({
      id: tempDelId,
      title: `Temp Delete ${runTag}`,
      titleNorm: `temp delete ${runTag}`,
      searchBlob: `temp delete ${runTag}`,
    });
    await insertAliasIndividually(
      tempDelId,
      `Temp Alias ${runTag}`,
      `temp_alias_${runTag}`,
    );
    const tempBeforeDel = await inspectFtsRowsForAnime(tempDelId);
    assertCondition(
      tempBeforeDel.length === 1,
      "trigger_failed",
      `Temp anime ${tempDelId} missing in FTS before delete test`,
    );
    await executeTrackedWrite(
      `DELETE FROM "catalog_anime" WHERE "id" = ?`,
      [tempDelId],
    );
    await executeTrackedWrite(
      `DELETE FROM "anime_alias" WHERE "anime_id" = ?`,
      [tempDelId],
    );
    const tempAfterDel = await inspectFtsRowsForAnime(tempDelId);
    assertCondition(
      tempAfterDel.length === 0,
      "trigger_failed",
      `catalog_anime_fts_ad failed to remove FTS row for deleted ${tempDelId}`,
    );
    triggersVerified.push("catalog_anime_fts_ad");

    // 7.7 Scoped synthetic FTS5 idempotency verification (NO global backfill, NO turso_sync_state reset!)
    const preIdempText = (await inspectFtsRowsForAnime(mainId))[0]?.combinedText ?? "";
    for (let pass = 0; pass < 2; pass += 1) {
      await executeTrackedWrite(
        `DELETE FROM "catalog_anime_fts" WHERE "anime_id" = ?`,
        [mainId],
      );
      await executeTrackedWrite(
        `INSERT INTO "catalog_anime_fts" ("anime_id", "combined_text")
         SELECT a."id", trim(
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
         )
         FROM "catalog_anime" a
         WHERE a."id" = ?`,
        [mainId],
      );
    }
    const postIdempRows = await inspectFtsRowsForAnime(mainId);
    assertCondition(
      postIdempRows.length === 1 && postIdempRows[0].combinedText === preIdempText,
      "trigger_failed",
      `Scoped FTS5 idempotency check altered combined_text or created duplicates for ${mainId}`,
    );

    // =========================================================================
    // 8. Seed remaining synthetic dataset for search/parity/ordering/visibility
    // =========================================================================
    const pctId = `${runTag}_pct`;
    const pctCtrlId = `${runTag}_1000`;
    const supplId = `${runTag}_suppl`;
    const diacriticsId = `${runTag}_diacritics`;
    const ftsAccentOnlyId = `${runTag}_fts_accent`;

    await insertAnimeTracked({
      id: pctId,
      title: `100% Girlfriend ${runTag}`,
      titleRomaji: `Hyakkano 100% ${runTag}`,
      titleNorm: `100% girlfriend ${runTag}`,
      searchBlob: `100% girlfriend ${runTag}`,
    });
    await insertAnimeTracked({
      id: pctCtrlId,
      title: `1000 Nights ${runTag}`,
      titleRomaji: `1000 Nights ${runTag}`,
      titleNorm: `1000 nights ${runTag}`,
      searchBlob: `1000 nights ${runTag}`,
    });
    await insertAnimeTracked({
      id: supplId,
      title: `Yoshinoya ${runTag}`,
      titleRomaji: `Yoshinoya ${runTag}`,
      titleNative: `𠮷野家_${runTag}`,
      titleNorm: `yoshinoya ${runTag}`,
      searchBlob: canTestBareThreeCharSuppl
        ? `yoshinoya 𠮷野家 𠮷野家_${runTag}`
        : `yoshinoya 𠮷野家_${runTag}`,
    });
    await insertAnimeTracked({
      id: diacriticsId,
      title: `Lenda Lendária ${runTag}`,
      titleRomaji: `Lenda Lendária ${runTag}`,
      titleNorm: `lenda lendaria ${runTag}`,
      searchBlob: `lenda lendaria ${runTag}`,
    });
    await insertAnimeTracked({
      id: ftsAccentOnlyId,
      title: `Evento Especial ${runTag}_accent`,
      titleRomaji: `Evento Especial ${runTag}_accent`,
      titleEnglish: `Pokémon ${runTag}_accent`,
      titleNorm: `evento especial ${runTag}_accent`,
      searchBlob: `evento especial ${runTag}_accent`,
    });

    // Ordering & tie-breaking dataset
    const ordEpNewId = `${runTag}_ord_ep_new`;
    const ordEpOldId = `${runTag}_ord_ep_old`;
    const ordNoEpNewId = `${runTag}_ord_noep_new`;
    const ordTieAId = `${runTag}_ord_tie_a`;
    const ordTieBId = `${runTag}_ord_tie_b`;

    await insertAnimeTracked({
      id: ordEpNewId,
      title: `${runTag} OrderSaga Alpha`,
      titleNorm: `${runTag} ordersaga alpha`,
      searchBlob: `${runTag} ordersaga alpha`,
      updatedAt: "2026-03-01T10:00:00.000Z",
    });
    await insertAnimeTracked({
      id: ordEpOldId,
      title: `${runTag} OrderSaga Beta`,
      titleNorm: `${runTag} ordersaga beta`,
      searchBlob: `${runTag} ordersaga beta`,
      updatedAt: "2026-02-01T10:00:00.000Z",
    });
    await insertAnimeTracked({
      id: ordNoEpNewId,
      title: `${runTag} OrderSaga Gamma`,
      titleNorm: `${runTag} ordersaga gamma`,
      searchBlob: `${runTag} ordersaga gamma`,
      updatedAt: "2026-03-05T10:00:00.000Z",
    });
    await insertAnimeTracked({
      id: ordTieAId,
      title: `${runTag} OrderSaga Tie A`,
      titleNorm: `${runTag} ordersaga tie a`,
      searchBlob: `${runTag} ordersaga tie a`,
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    await insertAnimeTracked({
      id: ordTieBId,
      title: `${runTag} OrderSaga Tie B`,
      titleNorm: `${runTag} ordersaga tie b`,
      searchBlob: `${runTag} ordersaga tie b`,
      updatedAt: "2026-01-01T00:00:00.000Z",
    });

    // Ensure NULL updatedAt rows work when ORDER BY puts NULLS LAST
    await insertEpisodeTracked({
      id: `${runTag}_ep_main`,
      animeId: mainId,
      audio: "sub",
      published: 1,
    });
    await insertEpisodeTracked({
      id: `${runTag}_ep_ord_new`,
      animeId: ordEpNewId,
      audio: "dub",
      published: 1,
    });
    await insertEpisodeTracked({
      id: `${runTag}_ep_ord_old`,
      animeId: ordEpOldId,
      audio: "sub",
      published: 1,
    });
    await insertEpisodeTracked({
      id: `${runTag}_ep_ord_draft`,
      animeId: ordNoEpNewId,
      audio: "sub",
      published: 0,
    });

    // Limit boundary dataset (6 items)
    for (let i = 1; i <= 6; i += 1) {
      await insertAnimeTracked({
        id: `${runTag}_lim_${String(i).padStart(2, "0")}`,
        title: `ParityLimit ${runTag} ${i}`,
        titleNorm: `paritylimit ${runTag} ${i}`,
        searchBlob: `paritylimit ${runTag} ${i}`,
        updatedAt: `2026-03-${String(10 + i).padStart(2, "0")}T10:00:00.000Z`,
      });
    }

    // Visibility exclusion dataset
    const visPubId = `${runTag}_vis_pub`;
    const visHidId = `${runTag}_vis_hid`;
    const visArchId = `${runTag}_vis_arch`;
    const visCnId = `${runTag}_vis_cn`;
    const visDupCnId = `${runTag}_vis_dup_cn`;
    const visBlockedId = `${runTag}_vis_blocked`;

    await insertAnimeTracked({
      id: visPubId,
      title: `VisTest Public ${runTag}_vis`,
      titleNorm: `vistest public ${runTag}_vis`,
      searchBlob: `vistest public ${runTag}_vis`,
      hidden: 0,
      countryOfOrigin: "JP",
    });
    await insertAnimeTracked({
      id: visHidId,
      title: `VisTest Hidden ${runTag}_vis`,
      titleNorm: `vistest hidden ${runTag}_vis`,
      searchBlob: `vistest hidden ${runTag}_vis`,
      hidden: 1,
      countryOfOrigin: "JP",
    });
    await insertAnimeTracked({
      id: visArchId,
      title: `VisTest Archived ${runTag}_vis`,
      titleNorm: `vistest archived ${runTag}_vis`,
      searchBlob: `vistest archived ${runTag}_vis`,
      archivedAt: "2026-01-01T00:00:00.000Z",
      countryOfOrigin: "JP",
    });
    await insertAnimeTracked({
      id: visCnId,
      title: `VisTest Donghua ${runTag}_vis`,
      titleNorm: `vistest donghua ${runTag}_vis`,
      searchBlob: `vistest donghua ${runTag}_vis`,
      countryOfOrigin: "CN",
    });
    await insertAnimeTracked({
      id: visDupCnId,
      title: `VisTest DupCN ${runTag}_vis`,
      titleNorm: `vistest dupcn ${runTag}_vis`,
      searchBlob: `vistest dupcn ${runTag}_vis`,
      countryOfOrigin: "JP",
      duplicateOfId: visCnId,
    });
    if (unusedBlockedAnilistId !== null) {
      await insertAnimeTracked({
        id: visBlockedId,
        title: `VisTest BlockedAnilist ${runTag}_vis`,
        anilistId: unusedBlockedAnilistId,
        titleNorm: `vistest blockedanilist ${runTag}_vis`,
        searchBlob: `vistest blockedanilist ${runTag}_vis`,
        countryOfOrigin: "JP",
      });
    }

    // =========================================================================
    // 9. Strict Bidirectional Parity Suite (LEGACY vs FTS5_HYBRID)
    // =========================================================================
    const parityCases: Array<{
      q: string;
      limit: number;
      expectedIds?: string[];
      assertLength?: number;
    }> = [
      { q: `Re:Zero [${runTag}]`, limit: 12, expectedIds: [mainId] },
      { q: `e:Zero [${runTag}]`, limit: 12, expectedIds: [mainId] },
      { q: `Steins;Gate ${runTag}`, limit: 12, expectedIds: [mainId] },
      { q: `veling ${runTag}`, limit: 12, expectedIds: [mainId] },
      { q: `進撃の巨人_${runTag}`, limit: 12, expectedIds: [mainId] },
      { q: `100% ${runTag}`, limit: 12, expectedIds: [pctId] },
      { q: `𠮷野家_${runTag}`, limit: 12, expectedIds: [supplId] },
      ...(canTestBareThreeCharSuppl
        ? [{ q: "𠮷野家", limit: 12, expectedIds: [supplId] }]
        : []),
      { q: `Lendária ${runTag}`, limit: 12, expectedIds: [diacriticsId] },
      { q: `lendaria ${runTag}`, limit: 12, expectedIds: [diacriticsId] },
      { q: aliasBetaUpdatedNorm, limit: 12, expectedIds: [mainId] },
      { q: aliasGamaNorm, limit: 12, expectedIds: [secondId] },
      {
        q: `${runTag} OrderSaga`,
        limit: 12,
        expectedIds: [
          ordEpNewId,
          ordEpOldId,
          ordNoEpNewId,
          ordTieAId,
          ordTieBId,
        ],
      },
      { q: `ParityLimit ${runTag}`, limit: 3, assertLength: 3 },
      { q: `ParityLimit ${runTag}`, limit: 50, assertLength: 6 },
      { q: `${runTag}_vis`, limit: 12, expectedIds: [visPubId] },
      ...(cleanTwoCharToken
        ? [{ q: cleanTwoCharToken, limit: 12, expectedIds: [mainId] }]
        : []),
    ];

    for (const tc of parityCases) {
      const legacyResults = await searchTursoCatalogAnimes(tc.q, tc.limit, {
        ...queryOpts,
        searchModeOverride: "legacy",
        bypassCache: true,
      });
      const fts5Results = await searchTursoCatalogAnimes(tc.q, tc.limit, {
        ...queryOpts,
        searchModeOverride: "fts5_hybrid",
        bypassCache: true,
      });

      const cmp = compareBidirectionalParity(
        tc.q,
        tc.limit,
        legacyResults,
        fts5Results,
      );
      parityChecks.push(cmp);

      assertCondition(
        cmp.ok,
        "parity_mismatch",
        `Strict parity failed for query="${tc.q}" limit=${tc.limit}: missingInFts5=[${cmp.missingInFts5.join(",")}] extraInFts5=[${cmp.extraInFts5.join(",")}] orderMatch=${String(cmp.orderMatch)} payloadMatch=${String(cmp.payloadMatch)}`,
      );

      if (tc.expectedIds) {
        assertCondition(
          isDeepStrictEqual(
            fts5Results.map((r) => r.id),
            tc.expectedIds,
          ),
          "parity_mismatch",
          `Unexpected exact IDs/order for query="${tc.q}": got=[${fts5Results.map((r) => r.id).join(",")}] expected=[${tc.expectedIds.join(",")}]`,
        );
      }
      if (tc.assertLength !== undefined) {
        assertCondition(
          fts5Results.length === tc.assertLength,
          "parity_mismatch",
          `Unexpected limit count for query="${tc.q}" limit=${tc.limit}: got=${fts5Results.length} expected=${tc.assertLength}`,
        );
      }
    }

    await options?.onStageForTest?.("after_parity");

    // =========================================================================
    // 10. Separate Edge, Fallback, Injection & BypassCache Checks
    // =========================================================================
    // 10.1 < 2 Unicode chars (including supplementary single codepoint "𠮷")
    for (const shortQ of ["", " ", "a", "𠮷"]) {
      const before = executedSqls.length;
      const shortRes = await searchTursoCatalogAnimes(shortQ, 12, {
        ...queryOpts,
        searchModeOverride: "fts5_hybrid",
        bypassCache: true,
      });
      assertCondition(
        shortRes.length === 0,
        "search_failed",
        `Short query "${shortQ}" must return []`,
      );
      const searchHits = executedSqls
        .slice(before)
        .filter((s) => s.includes("catalog_anime_fts") || s.includes("LIKE ?"));
      assertCondition(
        searchHits.length === 0,
        "search_failed",
        `Short query "${shortQ}" must not issue search SQL queries`,
      );
    }
    edgeChecksPassed.push("short_queries_<2_unicode_chars");

    // 10.2 Exact 2-char LEGACY fallback path & SQL verification
    if (cleanTwoCharToken) {
      executedSqls.length = 0;
      const twoCharHybrid = await searchTursoCatalogAnimes(
        cleanTwoCharToken,
        12,
        {
          ...queryOpts,
          searchModeOverride: "fts5_hybrid",
          bypassCache: true,
        },
      );
      assertCondition(
        twoCharHybrid.map((a) => a.id).includes(mainId),
        "search_failed",
        `2-char LEGACY fallback missed ${mainId}`,
      );
      assertCondition(
        executedSqls.some((s) => s.includes("LIKE ? ESCAPE '\\'")),
        "search_failed",
        `2-char query in fts5_hybrid must use LIKE fallback`,
      );
      assertCondition(
        !executedSqls.some((s) => s.includes("MATCH ?")),
        "search_failed",
        `2-char query in fts5_hybrid must NEVER invoke FTS5 MATCH`,
      );
      edgeChecksPassed.push("2char_legacy_fallback_path");
    }

    // 10.3 Bare 3 supplementary Unicode chars path ("𠮷野家")
    if (canTestBareThreeCharSuppl) {
      executedSqls.length = 0;
      const bareSuppl = await searchTursoCatalogAnimes("𠮷野家", 12, {
        ...queryOpts,
        searchModeOverride: "fts5_hybrid",
        bypassCache: true,
      });
      assertCondition(
        Array.from("𠮷野家").length === 3 &&
          bareSuppl.length === 1 &&
          bareSuppl[0].id === supplId &&
          executedSqls.some((s) => s.includes(`"catalog_anime_fts" MATCH ?`)),
        "search_failed",
        `3-char supplementary Unicode FTS5 check failed`,
      );
      edgeChecksPassed.push("3char_supplementary_unicode_fts5");
    }

    // 10.4 Documented remove_diacritics 1 capability (separate from parity!)
    const ftsAccentOnlyLegacy = await searchTursoCatalogAnimes(
      `pokemon ${runTag}_accent`,
      12,
      {
        ...queryOpts,
        searchModeOverride: "legacy",
        bypassCache: true,
      },
    );
    const ftsAccentOnlyHybrid = await searchTursoCatalogAnimes(
      `pokemon ${runTag}_accent`,
      12,
      {
        ...queryOpts,
        searchModeOverride: "fts5_hybrid",
        bypassCache: true,
      },
    );
    assertCondition(
      ftsAccentOnlyLegacy.length === 0 &&
        ftsAccentOnlyHybrid.length === 1 &&
        ftsAccentOnlyHybrid[0].id === ftsAccentOnlyId,
      "search_failed",
      `FTS5 remove_diacritics 1 check failed for ${ftsAccentOnlyId}`,
    );
    edgeChecksPassed.push("fts5_remove_diacritics_capability");

    // 10.5 FTS5 operator & SQLi safety
    assertCondition(
      quoteTursoFts5Phrase('a"b') === '"a""b"',
      "search_failed",
      "quoteTursoFts5Phrase failed quote escaping",
    );
    for (const inj of [
      `' OR 1=1 --`,
      `${runTag} OR ${secondId}`,
      `${runTag} NOT ${mainId}`,
      `${runTag} NEAR ${secondId}`,
      `title:${runTag}`,
      `*${runTag}*`,
      `-${runTag}`,
      `"${runTag}"`,
    ]) {
      const injRes = await searchTursoCatalogAnimes(inj, 12, {
        ...queryOpts,
        searchModeOverride: "fts5_hybrid",
        bypassCache: true,
      });
      assertCondition(
        injRes.length === 0,
        "search_failed",
        `Injection/operator query returned non-empty result: ${inj}`,
      );
    }
    edgeChecksPassed.push("fts5_injection_hardening");

    // 10.6 Real bypassCache verification across searchLocalCatalogAnime (L1 / L2 / visibility)
    // Sem chamar invalidateLocalCatalogSearchCache (zero efeito colateral em Redis de produção)
    executedSqls.length = 0;
    const overlayRes1 = await searchLocalCatalogAnime(
      `Steins;Gate ${runTag}`,
      12,
      {
        bypassCache: true,
        connectionProfile: "staging",
        searchModeOverride: "fts5_hybrid",
        clientOverride: spyClient,
      },
    );
    const firstMatchCount = executedSqls.filter((s) =>
      s.includes(`"catalog_anime_fts" MATCH ?`),
    ).length;

    const overlayRes2 = await searchLocalCatalogAnime(
      `Steins;Gate ${runTag}`,
      12,
      {
        bypassCache: true,
        connectionProfile: "staging",
        searchModeOverride: "fts5_hybrid",
        clientOverride: spyClient,
      },
    );
    const secondMatchCount = executedSqls.filter((s) =>
      s.includes(`"catalog_anime_fts" MATCH ?`),
    ).length;

    assertCondition(
      overlayRes1.map((a) => a.id).includes(mainId) &&
        isDeepStrictEqual(overlayRes1, overlayRes2) &&
        firstMatchCount === 1 &&
        secondMatchCount === 2,
      "search_failed",
      `bypassCache check failed: firstMatchCount=${firstMatchCount}, secondMatchCount=${secondMatchCount}`,
    );
    bypassCacheVerified = true;
    edgeChecksPassed.push("bypass_cache_verified");
  } catch (err) {
    if (err instanceof StagingValidationStepError) {
      primaryOutcome = err.outcome;
      primaryErrorMessage = sanitizeText(err.message, secrets);
    } else if (err instanceof TursoError) {
      primaryOutcome = "search_failed";
      primaryErrorMessage = sanitizeText(err.message, secrets);
    } else {
      primaryOutcome = "search_failed";
      primaryErrorMessage = sanitizeText(
        err instanceof Error ? err.message : String(err),
        secrets,
      );
    }
    logErr(`[turso:staging:fts5] Validation step failed (${primaryOutcome}): ${primaryErrorMessage}`);
  } finally {
    await runResilientCleanup();
  }

  // 11. Post-cleanup FTS5 integrity verification
  let postIntegrity: TursoSearchFts5IntegrityReport | null = null;
  let postIntegrityErr: string | null = null;
  try {
    postIntegrity = await verifyTursoCatalogSearchFts5Integrity(queryOpts);
  } catch (err) {
    postIntegrityErr = sanitizeText(
      err instanceof Error ? err.message : String(err),
      secrets,
    );
  }

  const integrityMatchesPre =
    Boolean(postIntegrity) &&
    Boolean(postIntegrity?.ok) &&
    Boolean(postIntegrity?.internalIntegrityOk) &&
    postIntegrity?.duplicateCount === 0 &&
    postIntegrity?.missingCount === 0 &&
    postIntegrity?.orphanCount === 0 &&
    postIntegrity?.staleCount === 0 &&
    postIntegrity?.animeCount === preIntegrity.animeCount &&
    postIntegrity?.ftsCount === preIntegrity.ftsCount;

  let finalOutcome: TursoStagingFts5ValidationOutcome;
  let finalErrorMessage = primaryErrorMessage;

  if (primaryOutcome) {
    finalOutcome = primaryOutcome;
    if (!cleanup.ok && cleanup.errors.length > 0) {
      finalErrorMessage = `${finalErrorMessage ?? "Validation failed"} | cleanup errors: ${cleanup.errors.join("; ")}`;
    }
  } else if (!cleanup.ok) {
    finalOutcome = "cleanup_failed";
    finalErrorMessage = `[turso:staging:fts5] Cleanup failed: ${cleanup.errors.join("; ")}`;
  } else if (!integrityMatchesPre) {
    finalOutcome = "integrity_failed";
    finalErrorMessage =
      postIntegrityErr ??
      `[turso:staging:fts5] Post-cleanup integrity mismatch (pre anime=${preIntegrity.animeCount}/fts=${preIntegrity.ftsCount}, post anime=${postIntegrity?.animeCount ?? -1}/fts=${postIntegrity?.ftsCount ?? -1}, internal=${String(postIntegrity?.internalIntegrityOk)}, missing=${postIntegrity?.missingCount ?? -1}, orphan=${postIntegrity?.orphanCount ?? -1}, stale=${postIntegrity?.staleCount ?? -1}, dup=${postIntegrity?.duplicateCount ?? -1})`;
  } else {
    finalOutcome = "success";
  }

  const report: TursoStagingFts5ValidationReport = {
    ok: finalOutcome === "success",
    outcome: finalOutcome,
    runTag,
    validatedAt: new Date().toISOString(),
    maskedHostname: cfg.maskedHostname ?? null,
    hostValidation,
    schemaVersion: schema.currentVersion,
    preIntegrity,
    postIntegrity,
    triggersVerified,
    parityChecks,
    edgeChecksPassed,
    bypassCacheVerified,
    cleanup,
    ...(finalErrorMessage ? { errorMessage: sanitizeText(finalErrorMessage, secrets) } : {}),
  };

  log(
    `[turso:staging:fts5] Completed outcome=${report.outcome} ok=${String(report.ok)} triggers=${triggersVerified.length}/6 parity=${parityChecks.filter((p) => p.ok).length}/${parityChecks.length} cleanupOk=${String(cleanup.ok)}`,
  );
  if (!report.ok && report.errorMessage) {
    logErr(`[turso:staging:fts5] Error: ${report.errorMessage}`);
  }

  writeGitHubStepSummary(report);
  return report;
  } finally {
    if (ownedClient && typeof ownedClient.close === "function") {
      try {
        ownedClient.close();
      } catch (closeErr) {
        try {
          logErr(
            `[turso:staging:fts5] Ignoring error while closing staging client: ${
              closeErr instanceof Error ? closeErr.message : String(closeErr)
            }`,
          );
        } catch {
          // ignore logger failure while closing
        }
      }
    }
  }
}

async function main(): Promise<void> {
  const report = await runTursoStagingFts5Validation();
  if (!report.ok) {
    process.exitCode = 1;
  }
}

const isEntrypoint =
  typeof process !== "undefined" &&
  Array.isArray(process.argv) &&
  Boolean(process.argv[1]) &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isEntrypoint) {
  main().catch((err) => {
    const sanitized = sanitizeTursoStagingErrorMessage(err);
    console.error("[turso:staging:fts5] Fatal error:", sanitized.errorMessage);
    process.exitCode = 1;
  });
}

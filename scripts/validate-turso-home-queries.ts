import { appendFileSync } from "node:fs";
import type { Client, InArgs, InStatement, ResultSet } from "@libsql/client/web";
import type { VisibilityIndexContext } from "../src/lib/public-visibility";
import {
  getTursoCatalogClient,
  getTursoCatalogConfigStatus,
  pingTursoCatalog,
  sanitizeTursoCatalogErrorMessage,
} from "../src/lib/turso-catalog";
import {
  getConfiguredCatalogReadSource,
  isTursoCatalogSyncEnabled,
} from "../src/lib/turso-catalog-config";
import {
  getTursoHomeHeroCatalogCandidates,
  getTursoHomePublicEpisodes,
  getTursoHomeRecentlyAdded,
  getTursoHomeTrendingCatalogCandidates,
  getTursoHomeTrendingCatalogCandidatesByIds,
  getTursoPublicVisibilityContext,
  TURSO_READ_MAX_EPISODES_LIMIT,
} from "../src/lib/turso-catalog-read.server";
import { inspectTursoCatalogSchema } from "../src/lib/turso-schema.server";
import { currentAnimeSeason, normalizeAnimeSeason, type OfficialAnimeSeason } from "../src/lib/utils";

const REQUIRED_0003_INDEXES = [
  "catalog_anime_year_upper_season_active_idx",
  "catalog_episode_pub_anime_order_idx",
  "catalog_episode_pub_jday_anime_idx",
  "episode_sources_ep_lang_status_idx",
] as const;

const DEFAULT_RUNS = 3;
const MIN_RUNS = 2;
const MAX_RUNS = 5;
const DEFAULT_EPISODES_LIMIT = TURSO_READ_MAX_EPISODES_LIMIT;
const DEFAULT_TARGET_SAMPLE_SIZE = 16;

type QueryName =
  | "getTursoHomePublicEpisodes"
  | "getTursoHomeRecentlyAdded"
  | "getTursoHomeTrendingCatalogCandidates"
  | "getTursoHomeTrendingCatalogCandidatesByIds"
  | "getTursoHomeHeroCatalogCandidates";

interface QueryRunRecord {
  pass: number;
  phase: "cold" | "warm";
  durationMs: number;
  sqlQueries: number;
  resultCount: number;
  status: string;
  ok: boolean;
  error?: string;
}

interface QuerySummary {
  name: QueryName;
  paramsSummary: Record<string, unknown>;
  allOk: boolean;
  coldMs: number | null;
  warmAvgMs: number | null;
  warmMinMs: number | null;
  warmMaxMs: number | null;
  resultCounts: number[];
  runs: QueryRunRecord[];
}

function stripLeadingSqlComments(sql: string): string {
  let s = sql.trimStart();
  while (s.length > 0) {
    if (s.startsWith("--")) {
      const nl = s.indexOf("\n");
      s = nl === -1 ? "" : s.slice(nl + 1).trimStart();
      continue;
    }
    if (s.startsWith("/*")) {
      const end = s.indexOf("*/");
      s = end === -1 ? "" : s.slice(end + 2).trimStart();
      continue;
    }
    break;
  }
  return s;
}

function assertReadOnlySqlStatement(sql: string): void {
  const cleaned = stripLeadingSqlComments(sql);
  if (!cleaned) {
    throw new Error("Read-only guard rejected empty SQL statement.");
  }
  if (!/^(SELECT|WITH|EXPLAIN)\b/i.test(cleaned)) {
    const firstWord = cleaned.split(/\s+/)[0] ?? "";
    throw new Error(
      `Read-only guard blocked non-SELECT SQL statement starting with "${firstWord}".`,
    );
  }
  const withoutStrings = cleaned
    .replace(/'(?:''|[^'])*'/g, "''")
    .replace(/"(?:""|[^"])*"/g, '""');
  const trimmedSemi = withoutStrings.replace(/;+\s*$/, "");
  if (trimmedSemi.includes(";")) {
    throw new Error("Read-only guard blocked multi-statement SQL.");
  }
  if (
    /\b(INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER|ATTACH|DETACH|VACUUM|REINDEX|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b/i.test(
      trimmedSemi,
    )
  ) {
    throw new Error("Read-only guard detected forbidden write/DDL keyword in SQL.");
  }
}

export function createReadOnlyInstrumentedClient(baseClient: Client): {
  client: Client;
  getQueryCount: () => number;
  resetQueryCount: () => void;
} {
  let queryCount = 0;

  const instrumented = {
    protocol: baseClient.protocol,
    closed: baseClient.closed,
    async execute(stmt: InStatement | string, args?: InArgs): Promise<ResultSet> {
      const sql = typeof stmt === "string" ? stmt : stmt.sql;
      assertReadOnlySqlStatement(sql);
      queryCount += 1;
      if (typeof stmt === "string") {
        return baseClient.execute({ sql: stmt, args: args ?? [] });
      }
      return baseClient.execute(stmt);
    },
    async batch(
      stmts: ReadonlyArray<InStatement | string>,
      mode?: "write" | "read" | "deferred",
    ): Promise<ResultSet[]> {
      if (mode === "write") {
        throw new Error("Read-only guard blocked batch(mode='write').");
      }
      for (const s of stmts) {
        assertReadOnlySqlStatement(typeof s === "string" ? s : s.sql);
      }
      queryCount += stmts.length;
      return baseClient.batch(
        stmts.map((s) => (typeof s === "string" ? { sql: s, args: [] } : s)),
        mode ?? "read",
      );
    },
    async transaction(): Promise<never> {
      throw new Error("Read-only guard blocked write transaction().");
    },
    async executeMultiple(): Promise<never> {
      throw new Error("Read-only guard blocked executeMultiple().");
    },
    async migrate(): Promise<never> {
      throw new Error("Read-only guard blocked migrate().");
    },
    sync:
      typeof baseClient.sync === "function"
        ? async () => {
            throw new Error("Read-only guard blocked sync().");
          }
        : undefined,
    close(): void {
      baseClient.close();
    },
    reconnect(): void {
      if (typeof baseClient.reconnect === "function") {
        baseClient.reconnect();
      }
    },
  };

  return {
    client: instrumented as unknown as Client,
    getQueryCount: () => queryCount,
    resetQueryCount: () => {
      queryCount = 0;
    },
  };
}

function readStringFlag(args: readonly string[], prefix: string): string | undefined {
  const match = args.find((a) => a.startsWith(prefix));
  if (!match) return undefined;
  const val = match.slice(prefix.length).trim();
  return val.length > 0 ? val : undefined;
}

function readIntArgOrEnv(
  args: readonly string[],
  flagPrefix: string,
  envName: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = readStringFlag(args, flagPrefix) ?? process.env[envName];
  if (!raw || !raw.trim()) return fallback;
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(parsed)));
}

function roundMs(ms: number): number {
  return Math.round(ms * 100) / 100;
}

async function sampleRepresentativeTargetIds(
  client: Client,
  limit = DEFAULT_TARGET_SAMPLE_SIZE,
): Promise<string[]> {
  const targetIds: string[] = [];
  const seen = new Set<string>();
  const pushUnique = (val: unknown) => {
    if (typeof val !== "string") return;
    const trimmed = val.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    targetIds.push(trimmed);
  };

  const catalogRes = await client.execute({
    sql: `SELECT "id", "anilistId", "malId"
          FROM "catalog_anime"
          WHERE "archived_at" IS NULL
            AND COALESCE("hidden", 0) = 0
            AND UPPER(TRIM(COALESCE("country_of_origin", ''))) <> 'CN'
          ORDER BY COALESCE("popularity", 0) DESC, COALESCE("updatedAt", '') DESC, "id" ASC
          LIMIT ?`,
    args: [limit],
  });

  for (const raw of catalogRes.rows) {
    const row = raw as Record<string, unknown>;
    if (targetIds.length >= limit) break;
    pushUnique(typeof row.id === "string" ? row.id : "");
    if (
      targetIds.length < limit &&
      typeof row.anilistId === "number" &&
      Number.isInteger(row.anilistId) &&
      row.anilistId > 0
    ) {
      pushUnique(String(row.anilistId));
    }
    if (
      targetIds.length < limit &&
      typeof row.malId === "number" &&
      Number.isInteger(row.malId) &&
      row.malId > 0
    ) {
      pushUnique(`mal-${row.malId}`);
    }
  }

  if (targetIds.length < limit) {
    const aliasRes = await client.execute({
      sql: `SELECT "old_id"
            FROM "catalog_anime_id_alias"
            WHERE "archived_at" IS NULL
              AND "current_id" IS NOT NULL
            LIMIT ?`,
      args: [Math.max(1, Math.min(4, limit - targetIds.length))],
    });
    for (const raw of aliasRes.rows) {
      const row = raw as Record<string, unknown>;
      if (targetIds.length >= limit) break;
      pushUnique(row.old_id);
    }
  }

  return targetIds.slice(0, limit);
}

function summarizeRuns(
  name: QueryName,
  paramsSummary: Record<string, unknown>,
  runs: QueryRunRecord[],
): QuerySummary {
  const warmOkDurations = runs
    .filter((r) => r.phase === "warm" && r.ok)
    .map((r) => r.durationMs);
  const coldRun = runs.find((r) => r.phase === "cold");

  return {
    name,
    paramsSummary,
    allOk: runs.length > 0 && runs.every((r) => r.ok),
    coldMs: coldRun ? coldRun.durationMs : null,
    warmAvgMs:
      warmOkDurations.length > 0
        ? roundMs(
            warmOkDurations.reduce((sum, v) => sum + v, 0) /
              warmOkDurations.length,
          )
        : null,
    warmMinMs:
      warmOkDurations.length > 0 ? roundMs(Math.min(...warmOkDurations)) : null,
    warmMaxMs:
      warmOkDurations.length > 0 ? roundMs(Math.max(...warmOkDurations)) : null,
    resultCounts: runs.map((r) => r.resultCount),
    runs,
  };
}

function writeGitHubStepSummary(report: {
  readSource: string;
  syncEnabled: boolean;
  schemaVersion: number;
  expectedVersion: number;
  schemaValid: boolean;
  present0003Indexes: string[];
  missing0003Indexes: string[];
  tableCounts: Record<string, number>;
  visibilityLoadMs: number;
  summaries: QuerySummary[];
}): void {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY?.trim();
  if (!summaryPath) return;

  const lines: string[] = [
    "## Turso Home Read-Only Validation",
    "",
    `- **Schema**: v${report.schemaVersion}/${report.expectedVersion} (\`schemaValid=${String(report.schemaValid)}\`)`,
    `- **0003 Indexes Present**: ${report.present0003Indexes.length}/${REQUIRED_0003_INDEXES.length}`,
    `- **Flags Preserved**: \`HIKARI_CATALOG_READ_SOURCE=${report.readSource}\`, \`TURSO_CATALOG_SYNC_ENABLED=${String(report.syncEnabled)}\``,
    `- **Visibility Preload**: ${report.visibilityLoadMs} ms`,
    "",
    "| Query | Status | Cold (ms) | Warm Avg (ms) | Warm Min/Max (ms) | Counts per Run | SQL Queries/Run |",
    "| --- | --- | ---: | ---: | ---: | --- | --- |",
  ];

  for (const s of report.summaries) {
    const statusBadge = s.allOk ? "OK" : "ERROR";
    const cold = s.coldMs !== null ? `${s.coldMs}` : "n/a";
    const warmAvg = s.warmAvgMs !== null ? `${s.warmAvgMs}` : "n/a";
    const warmRange =
      s.warmMinMs !== null && s.warmMaxMs !== null
        ? `${s.warmMinMs} / ${s.warmMaxMs}`
        : "n/a";
    const counts = s.resultCounts.join(", ");
    const sqlCounts = s.runs.map((r) => r.sqlQueries).join(", ");
    lines.push(
      `| \`${s.name}\` | ${statusBadge} | ${cold} | ${warmAvg} | ${warmRange} | ${counts} | ${sqlCounts} |`,
    );
  }

  const errors = report.summaries.flatMap((s) =>
    s.runs
      .filter((r) => !r.ok || r.error)
      .map((r) => `- \`${s.name}\` (pass ${r.pass}, ${r.phase}): ${r.error ?? "failed"}`),
  );
  if (errors.length > 0) {
    lines.push("", "### Errors", ...errors);
  }

  lines.push("");
  appendFileSync(summaryPath, `${lines.join("\n")}\n`, "utf8");
}

export async function runTursoHomeReadValidation(options?: {
  clientOverride?: Client;
  runs?: number;
  episodesLimit?: number;
  seasonOverride?: OfficialAnimeSeason;
  yearOverride?: number;
}): Promise<{
  ok: boolean;
  summaries: QuerySummary[];
}> {
  const args = process.argv.slice(2);
  const runs =
    options?.runs ??
    readIntArgOrEnv(
      args,
      "--runs=",
      "TURSO_VALIDATE_RUNS",
      DEFAULT_RUNS,
      MIN_RUNS,
      MAX_RUNS,
    );
  const episodesLimit =
    options?.episodesLimit ??
    readIntArgOrEnv(
      args,
      "--episodes-limit=",
      "TURSO_VALIDATE_EPISODES_LIMIT",
      DEFAULT_EPISODES_LIMIT,
      1,
      TURSO_READ_MAX_EPISODES_LIMIT,
    );

  const readSource = getConfiguredCatalogReadSource();
  const syncEnabled = isTursoCatalogSyncEnabled();
  const configStatus = getTursoCatalogConfigStatus();

  if (!options?.clientOverride && !configStatus.configured) {
    console.error(
      "[turso:validate-home] Missing or invalid dedicated Turso Catalog credentials:",
      JSON.stringify({
        reason: configStatus.reason,
        readSource,
        syncEnabled,
      }),
    );
    return { ok: false, summaries: [] };
  }

  const baseClient = options?.clientOverride ?? getTursoCatalogClient();
  if (!baseClient) {
    console.error("[turso:validate-home] Could not initialize Turso catalog client.");
    return { ok: false, summaries: [] };
  }

  const { client: roClient, getQueryCount, resetQueryCount } =
    createReadOnlyInstrumentedClient(baseClient);

  const ping = await pingTursoCatalog({ clientOverride: roClient });
  console.log(
    "[turso:validate-home] environment & ping:",
    JSON.stringify({
      config: options?.clientOverride
        ? { configured: true, mode: "clientOverride" }
        : configStatus,
      readSource,
      syncEnabled,
      ping,
    }),
  );

  if (!ping.ok) {
    return { ok: false, summaries: [] };
  }

  const schema = await inspectTursoCatalogSchema({ clientOverride: roClient });
  const existingIndexSet = new Set(schema.existingIndexes);
  const present0003Indexes = REQUIRED_0003_INDEXES.filter((name) =>
    existingIndexSet.has(name),
  );
  const missing0003Indexes = REQUIRED_0003_INDEXES.filter(
    (name) => !existingIndexSet.has(name),
  );

  console.log(
    "[turso:validate-home] schema check:",
    JSON.stringify({
      schemaValid: schema.schemaValid,
      currentVersion: schema.currentVersion,
      expectedVersion: schema.expectedVersion,
      totalExistingIndexes: schema.existingIndexes.length,
      missingTables: schema.missingTables,
      missingIndexes: schema.missingIndexes,
      present0003Indexes,
      missing0003Indexes,
      counts: schema.counts,
    }),
  );

  if (!schema.schemaValid || missing0003Indexes.length > 0) {
    console.error(
      "[turso:validate-home] Schema validation failed; aborting read validation.",
    );
    return { ok: false, summaries: [] };
  }

  const visStart = performance.now();
  const visCtx: VisibilityIndexContext = await getTursoPublicVisibilityContext({
    clientOverride: roClient,
    bypassCache: true,
  });
  const visibilityLoadMs = roundMs(performance.now() - visStart);

  const nowMs = Date.now();
  const fallbackSeason = currentAnimeSeason(new Date(nowMs));
  const rawSeason =
    options?.seasonOverride ??
    readStringFlag(args, "--season=") ??
    process.env.TURSO_VALIDATE_SEASON;
  const currentSeason: OfficialAnimeSeason =
    normalizeAnimeSeason(rawSeason) ?? fallbackSeason.season;
  const currentYear =
    options?.yearOverride ??
    readIntArgOrEnv(
      args,
      "--year=",
      "TURSO_VALIDATE_YEAR",
      fallbackSeason.year,
      1970,
      2100,
    );

  const sampleTargetIds = await sampleRepresentativeTargetIds(roClient);

  console.log(
    "[turso:validate-home] representative params:",
    JSON.stringify({
      runs,
      episodesLimit,
      currentSeason,
      currentYear,
      sampleTargetIdsCount: sampleTargetIds.length,
      visibilityLoadMs,
    }),
  );

  const readOpts = {
    clientOverride: roClient,
    visCtx,
  };

  async function measurePasses(
    name: QueryName,
    paramsSummary: Record<string, unknown>,
    fn: () => Promise<{ resultCount: number; status: string; ok: boolean; error?: string }>,
  ): Promise<QuerySummary> {
    const records: QueryRunRecord[] = [];
    for (let pass = 1; pass <= runs; pass += 1) {
      const phase: "cold" | "warm" = pass === 1 ? "cold" : "warm";
      resetQueryCount();
      const start = performance.now();
      try {
        const res = await fn();
        records.push({
          pass,
          phase,
          durationMs: roundMs(performance.now() - start),
          sqlQueries: getQueryCount(),
          resultCount: res.resultCount,
          status: res.status,
          ok: res.ok,
          ...(res.error ? { error: sanitizeTursoCatalogErrorMessage(res.error).errorMessage } : {}),
        });
      } catch (err) {
        const sanitized = sanitizeTursoCatalogErrorMessage(err);
        records.push({
          pass,
          phase,
          durationMs: roundMs(performance.now() - start),
          sqlQueries: getQueryCount(),
          resultCount: 0,
          status: "error",
          ok: false,
          error: sanitized.errorMessage,
        });
      }
    }
    const summary = summarizeRuns(name, paramsSummary, records);
    console.log(`[turso:validate-home] ${name}:`, JSON.stringify(summary));
    return summary;
  }

  const summaries: QuerySummary[] = [];

  // 1. getTursoHomePublicEpisodes
  summaries.push(
    await measurePasses(
      "getTursoHomePublicEpisodes",
      { limit: episodesLimit, offset: 0 },
      async () => {
        const res = await getTursoHomePublicEpisodes(
          { limit: episodesLimit, offset: 0 },
          readOpts,
        );
        return {
          resultCount: res.episodes.length,
          status: res.status,
          ok: res.status !== "error",
          ...(res.error ? { error: res.error } : {}),
        };
      },
    ),
  );

  // 2. getTursoHomeRecentlyAdded
  summaries.push(
    await measurePasses("getTursoHomeRecentlyAdded", {}, async () => {
      const res = await getTursoHomeRecentlyAdded(readOpts);
      return {
        resultCount: res.items.length,
        status: res.status,
        ok: res.status !== "error",
        ...(res.error ? { error: res.error } : {}),
      };
    }),
  );

  // 3. getTursoHomeTrendingCatalogCandidates
  summaries.push(
    await measurePasses(
      "getTursoHomeTrendingCatalogCandidates",
      {
        currentSeason,
        currentYear,
        onlyBasePool: true,
      },
      async () => {
        const rows = await getTursoHomeTrendingCatalogCandidates(
          {
            currentSeason,
            currentYear,
            nowMs,
            onlyBasePool: true,
          },
          readOpts,
        );
        return {
          resultCount: rows.length,
          status: rows.length > 0 ? "success" : "empty",
          ok: true,
        };
      },
    ),
  );

  // 4. getTursoHomeTrendingCatalogCandidatesByIds
  summaries.push(
    await measurePasses(
      "getTursoHomeTrendingCatalogCandidatesByIds",
      { targetIdsCount: sampleTargetIds.length },
      async () => {
        const rows = await getTursoHomeTrendingCatalogCandidatesByIds(
          sampleTargetIds,
          readOpts,
        );
        return {
          resultCount: rows.length,
          status: rows.length > 0 ? "success" : "empty",
          ok: true,
        };
      },
    ),
  );

  // 5. getTursoHomeHeroCatalogCandidates
  summaries.push(
    await measurePasses(
      "getTursoHomeHeroCatalogCandidates",
      { targetIdsCount: sampleTargetIds.length },
      async () => {
        const rows = await getTursoHomeHeroCatalogCandidates(
          { targetIds: sampleTargetIds },
          readOpts,
        );
        return {
          resultCount: rows.length,
          status: rows.length > 0 ? "success" : "empty",
          ok: true,
        };
      },
    ),
  );

  const allOk = summaries.every((s) => s.allOk);

  writeGitHubStepSummary({
    readSource,
    syncEnabled,
    schemaVersion: schema.currentVersion,
    expectedVersion: schema.expectedVersion,
    schemaValid: schema.schemaValid,
    present0003Indexes: [...present0003Indexes],
    missing0003Indexes: [...missing0003Indexes],
    tableCounts: schema.counts,
    visibilityLoadMs,
    summaries,
  });

  console.log(
    "[turso:validate-home] final summary:",
    JSON.stringify({
      ok: allOk,
      readSource,
      syncEnabled,
      schemaVersion: schema.currentVersion,
      queriesValidated: summaries.length,
      failedQueries: summaries.filter((s) => !s.allOk).map((s) => s.name),
    }),
  );

  return { ok: allOk, summaries };
}

async function main(): Promise<void> {
  const result = await runTursoHomeReadValidation();
  if (!result.ok) {
    process.exitCode = 1;
  }
}

const isEntrypoint =
  typeof process !== "undefined" &&
  Array.isArray(process.argv) &&
  Boolean(process.argv[1]) &&
  import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/"));

if (isEntrypoint) {
  main().catch((err) => {
    const sanitized = sanitizeTursoCatalogErrorMessage(err);
    console.error("[turso:validate-home] unexpected error:", sanitized.errorMessage);
    process.exit(1);
  });
}

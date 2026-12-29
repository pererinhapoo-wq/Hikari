import { relative, resolve, sep } from "node:path";
import {
  FOUR_DB_CONFIRMATION_TOKEN,
  assertRealExecutionAuthorized,
  type OfflineBudgetLimits,
  type OfflineDryRunPlan,
} from "../src/lib/kitsu-import/offline-four-db";
import {
  executeVerifiedOfflineStagingToTurso,
  readOfflineExecutionJson,
  writeOfflineExecutionJson,
} from "../src/lib/kitsu-import/offline-four-db-remote-executor.server";
import type { FourDbLogicalName } from "../src/lib/kitsu-import/offline-four-db";
import type { FourDbTursoTargetConfig } from "../src/lib/kitsu-import/turso-remote-batch";

interface BackupManifest {
  verifiedAt?: string;
  dbs?: Record<string, { sha256?: string; verified?: boolean }>;
}

interface StagingManifest {
  sourceFingerprintSha256: string;
}

function parseArgs(argv: string[]) {
  const values = new Map<string, string>();
  const flags = new Set<string>();
  for (const raw of argv) {
    if (!raw.startsWith("--")) continue;
    const separator = raw.indexOf("=");
    if (separator < 0) flags.add(raw.slice(2));
    else values.set(raw.slice(2, separator), raw.slice(separator + 1));
  }
  return { values, flags };
}

function required(values: Map<string, string>, name: string): string {
  const value = values.get(name)?.trim();
  if (!value) throw new Error(`Argumento obrigatório ausente: --${name}=...`);
  return value;
}

function loadTargetsFromEnvironment(): FourDbTursoTargetConfig {
  const envNames: Record<FourDbLogicalName, [string, string]> = {
    "hikari-catalog-principal": [
      "TURSO_CATALOG_PRIMARY_DATABASE_URL",
      "TURSO_CATALOG_PRIMARY_AUTH_TOKEN",
    ],
    "hikari-entities": ["TURSO_ENTITIES_DATABASE_URL", "TURSO_ENTITIES_AUTH_TOKEN"],
    "hikari-episodes": ["TURSO_EPISODES_DATABASE_URL", "TURSO_EPISODES_AUTH_TOKEN"],
    "hikari-public-read": ["TURSO_PUBLIC_READ_DATABASE_URL", "TURSO_PUBLIC_READ_AUTH_TOKEN"],
  };
  const targets = {} as FourDbTursoTargetConfig;
  for (const [db, [urlName, tokenName]] of Object.entries(envNames) as Array<
    [FourDbLogicalName, [string, string]]
  >) {
    targets[db] = {
      url: process.env[urlName] ?? "",
      authToken: process.env[tokenName] ?? "",
    };
  }
  return targets;
}

async function main(): Promise<void> {
  const { values, flags } = parseArgs(process.argv.slice(2));
  const artifactRoot = resolve(required(values, "artifact-dir"));
  const manifestRelativePath = values.get("manifest") ??
    "artifacts/kitsu-offline-four-db-plan/staging-manifest.json";
  const plan = readOfflineExecutionJson<OfflineDryRunPlan>(required(values, "plan"));
  const backupManifest = readOfflineExecutionJson<BackupManifest>(required(values, "backup-manifest"));
  const stagingManifestPath = resolve(artifactRoot, manifestRelativePath);
  const manifestPathFromRoot = relative(artifactRoot, stagingManifestPath);
  if (!manifestPathFromRoot || manifestPathFromRoot === ".." || manifestPathFromRoot.startsWith(`..${sep}`)) {
    throw new Error("Manifesto de staging fora do artifact root.");
  }
  const stagingManifest = readOfflineExecutionJson<StagingManifest>(stagingManifestPath);

  if (!plan.ok || !plan.executionApprovalEligible || !Array.isArray(plan.tableEstimates)) {
    throw new Error("Plano offline não está aprovado para execução.");
  }
  const nonEmptyTables = plan.tableEstimates.filter((table) =>
    !Number.isSafeInteger(table.rowsToDelete) || table.rowsToDelete !== 0,
  );
  if (nonEmptyTables.length > 0) {
    throw new Error(`Executor insert-only exige tabelas de conteúdo vazias; detectadas ${nonEmptyTables.length} tabela(s) com linhas existentes. A limpeza deve ocorrer em etapa separada, com backup verificado.`);
  }

  if (plan.sourceFingerprintSha256 !== stagingManifest.sourceFingerprintSha256) {
    throw new Error("O plano de dry-run não corresponde ao fingerprint do artifact de staging.");
  }

  const approvedLimits = plan.budgetLimits as OfflineBudgetLimits;
  const targets = loadTargetsFromEnvironment();
  const targetUrls = Object.fromEntries(
    Object.entries(targets).map(([db, target]) => [db, target.url]),
  ) as Record<FourDbLogicalName, string>;

  assertRealExecutionAuthorized({
    mode: "EXECUTE",
    confirm: flags.has("confirm"),
    confirmFourDbs: values.get("confirm-four-dbs"),
    explicitAuthorization: values.get("authorization"),
    backupManifest,
    approvedLimits,
    plan,
    env: process.env,
    targetUrls,
    unlockAuditLock: false,
  });

  const summary = await executeVerifiedOfflineStagingToTurso({
    artifactRoot,
    manifestRelativePath,
    targets,
    budgetLimits: approvedLimits,
    batchConfig: plan.batchConfig,
  });

  const reportPath = values.get("report") ?? "artifacts/kitsu-offline-four-db-execution/execution-report.json";
  writeOfflineExecutionJson(reportPath, summary);
  process.stdout.write(`${JSON.stringify({
    ok: true,
    completed: summary.completed,
    checkpointRunId: summary.checkpointRunId,
    totals: summary.totals,
    reportPath: resolve(reportPath),
    confirmationTokenRequired: FOUR_DB_CONFIRMATION_TOKEN,
  }, null, 2)}\\n`);
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\\n`);
  process.exitCode = 1;
});

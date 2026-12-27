import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import type { Client } from "@libsql/client/web";
import { KitsuApiClient } from "../src/lib/kitsu-import/kitsu-client.server";
import {
  readTursoCatalogPrimaryConfig,
  readTursoEpisodesConfig,
  readTursoPublicReadConfig,
  requireTursoCatalogPrimaryClient,
  requireTursoEpisodesClient,
  requireTursoPublicReadClient,
} from "../src/lib/turso-catalog";
import {
  readTursoEntitiesConfig,
  requireTursoEntitiesClient,
} from "../src/lib/turso-entities";
import {
  isValidIsoTimestamp,
} from "../src/lib/kitsu-import/incremental-adapter.server";
import {
  runKitsuIncrementalDryRun,
  type FourDbReadOnlyClients,
  type KitsuIncrementalDryRunResult,
} from "../src/lib/four-db-dry-run-planner.server";

const MAX_PAGE_SIZE = 20;
const MAX_PAGES = 1;
const MAX_KITSU_REQUESTS = 2;
const MAX_DB_READS = 24;
const MAX_DB_READS_PER_DATABASE = 6;

export interface KitsuDryRunCliOptions {
  help: boolean;
  initialSinceIso?: string;
  pageSize: number;
  maxPages: number;
  maxKitsuRequests: number;
  maxDbReads: number;
}

export interface TursoConfigCheck {
  configured: boolean;
  reason?: string;
}

export function validateFourDbTursoConfigs(configs: Record<string, TursoConfigCheck>): void {
  const required = [
    "hikari-catalog-principal",
    "hikari-entities",
    "hikari-episodes",
    "hikari-public-read",
  ] as const;
  const missing = required.filter((name) => configs[name]?.configured !== true);
  if (missing.length > 0) {
    const details = missing.map((name) => {
      const reason = configs[name]?.reason ?? "missing_configuration";
      return `${name} (${reason})`;
    });
    throw new Error(
      `DRY-RUN bloqueado: configure as credenciais dos quatro bancos Turso autorizados: ${details.join(", ")}.`,
    );
  }
}

function parsePositiveInteger(value: string, name: string, maximum: number): number {
  if (!/^\d+$/.test(value)) {
    throw new Error(`${name} deve ser um inteiro positivo.`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`${name} deve ser um inteiro positivo.`);
  }
  if (parsed > maximum) {
    throw new Error(`${name} deve estar entre 1 e ${maximum}.`);
  }
  return parsed;
}

export function parseKitsuDryRunArgs(
  argv: string[],
  env: Record<string, string | undefined> = process.env,
): KitsuDryRunCliOptions {
  let initialSinceIso = env.HIKARI_KITSU_INITIAL_SINCE?.trim() || undefined;
  let pageSize = 5;
  let maxPages = 1;
  let maxKitsuRequests = 2;
  let maxDbReads = 24;
  let help = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (arg === "--initial-since") {
      const value = argv[++index];
      if (!value) throw new Error("--initial-since exige um timestamp ISO-8601.");
      initialSinceIso = value;
      continue;
    }
    if (arg === "--page-size") {
      const value = argv[++index];
      if (!value) throw new Error("--page-size exige um valor.");
      pageSize = parsePositiveInteger(value, "--page-size", MAX_PAGE_SIZE);
      continue;
    }
    if (arg === "--max-pages") {
      const value = argv[++index];
      if (!value) throw new Error("--max-pages exige um valor.");
      maxPages = parsePositiveInteger(value, "--max-pages", MAX_PAGES);
      continue;
    }
    throw new Error(`Argumento não reconhecido: ${arg}. Use --help para ver as opções.`);
  }

  if (initialSinceIso && !isValidIsoTimestamp(initialSinceIso)) {
    throw new Error(
      "initialSinceIso inválido. Informe uma data ISO-8601 completa, por exemplo 2026-01-01T00:00:00.000Z.",
    );
  }

  return { help, initialSinceIso, pageSize, maxPages, maxKitsuRequests, maxDbReads };
}

export async function closeReadOnlyClients(
  clients: FourDbReadOnlyClients,
): Promise<void> {
  const uniqueClients = Array.from(
    new Set(
      Object.values(clients).filter((client): client is Client => Boolean(client)),
    ),
  );
  const results = await Promise.allSettled(uniqueClients.map((client) => client.close()));
  if (results.some((result) => result.status === "rejected")) {
    // Não imprimir detalhes: mensagens de clientes podem conter dados de conexão.
    process.stderr.write("Aviso: pelo menos um cliente Turso não confirmou o fechamento.\n");
  }
}

export async function runWithReadOnlyClients<T>(
  clients: FourDbReadOnlyClients,
  action: (clients: FourDbReadOnlyClients) => Promise<T>,
): Promise<T> {
  try {
    return await action(clients);
  } finally {
    await closeReadOnlyClients(clients);
  }
}

function readFourDbConfigs(): Record<string, TursoConfigCheck> {
  return {
    "hikari-catalog-principal": readTursoCatalogPrimaryConfig(),
    "hikari-entities": readTursoEntitiesConfig(),
    "hikari-episodes": readTursoEpisodesConfig(),
    "hikari-public-read": readTursoPublicReadConfig(),
  };
}

export function assertKitsuDryRunInvariants(result: KitsuIncrementalDryRunResult): void {
  if (
    result.mode !== "DRY_RUN" ||
    result.writesExecuted !== 0 ||
    result.checkpointsSaved !== 0 ||
    result.locksMutated !== 0 ||
    result.cycleReport.mode !== "dry-run" ||
    result.cycleReport.writesExecuted !== 0 ||
    result.plan.mode !== "DRY_RUN" ||
    result.plan.writesExecuted !== 0
  ) {
    throw new Error(
      "DRY-RUN interrompido: o resultado não confirmou zero escritas, checkpoints e mutações de lock.",
    );
  }
}

export async function executeKitsuIncrementalDryRun(
  options: KitsuDryRunCliOptions,
): Promise<KitsuIncrementalDryRunResult> {
  validateFourDbTursoConfigs(readFourDbConfigs());

  const clients: FourDbReadOnlyClients = {};
  return runWithReadOnlyClients(clients, async () => {
    // Os factories são os únicos pontos de criação dos quatro clientes.
    // Nenhum fallback para o Turso legado é permitido.
    clients.catalogPrincipal = requireTursoCatalogPrimaryClient();
    clients.entities = requireTursoEntitiesClient();
    clients.episodes = requireTursoEpisodesClient();
    clients.publicRead = requireTursoPublicReadClient();

    const result = await runKitsuIncrementalDryRun({
      clients,
      initialSinceIso: options.initialSinceIso,
      pageSize: options.pageSize,
      maxPages: options.maxPages,
    });
    assertKitsuDryRunInvariants(result);
    return result;
  });
}

function printHelp(): void {
  process.stdout.write(
    [
      "Hikari Principal — Kitsu incremental DRY-RUN",
      "",
      "Uso:",
      "  npm run dry-run:kitsu -- [opções]",
      "",
      "Opções:",
      "  --initial-since <ISO>  Marco inicial explícito se não houver checkpoint Kitsu.",
      "  --page-size <n>        Registros por página (1-100; padrão: 20).",
      "  --max-pages <n>        Limite de páginas (1-25; padrão: 1).",
      "  --help                 Exibe esta ajuda.",
      "",
      "Alternativa para o marco inicial: HIKARI_KITSU_INITIAL_SINCE.",
      "O runner nunca grava dados, checkpoints ou locks.",
      "",
    ].join("\n"),
  );
}

function printReport(result: KitsuIncrementalDryRunResult): void {
  const complete =
    result.cycleReport.hasMore === false &&
    result.plan.collisionVerificationComplete === true;
  const reviewRequired =
    !complete ||
    result.plan.conflicts.length > 0 ||
    result.plan.unmatchedReferences.length > 0 ||
    result.plan.anomalies.length > 0 ||
    result.adapterStats.anomalies.length > 0;
  const report = {
    status: reviewRequired ? "dry_run_generated_review_required" : "dry_run_generated",
    reviewRequired,
    safety: {
      mode: "DRY_RUN",
      writesExecuted: 0,
      checkpointsSaved: 0,
      locksMutated: 0,
      migrationsExecuted: 0,
      cronConfigured: false,
    },
    complete,
    source: "kitsu",
    cycleReport: result.cycleReport,
    adapterStats: result.adapterStats,
    plan: result.plan,
  };
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (!complete) process.exitCode = 2;
}

async function main(): Promise<void> {
  try {
    const options = parseKitsuDryRunArgs(process.argv.slice(2));
    if (options.help) {
      printHelp();
      return;
    }
    const result = await executeKitsuIncrementalDryRun(options);
    printReport(result);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Erro desconhecido no runner DRY-RUN.";
    process.stderr.write(`Kitsu DRY-RUN não executado: ${message}\n`);
    process.exitCode = 1;
  }
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : "";
if (invokedPath && import.meta.url === invokedPath) {
  await main();
}

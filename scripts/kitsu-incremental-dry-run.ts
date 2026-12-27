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
    if (arg === "--max-kitsu-requests") {
      const value = argv[++index];
      if (!value) throw new Error("--max-kitsu-requests exige um valor.");
      maxKitsuRequests = parsePositiveInteger(value, "--max-kitsu-requests", MAX_KITSU_REQUESTS);
      continue;
    }
    if (arg === "--max-db-reads") {
      const value = argv[++index];
      if (!value) throw new Error("--max-db-reads exige um valor.");
      maxDbReads = parsePositiveInteger(value, "--max-db-reads", MAX_DB_READS);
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

export interface KitsuDryRunBudgetUsage {
  kitsuRequests: number;
  maxKitsuRequests: number;
  databaseReads: number;
  maxDatabaseReads: number;
  readsByDatabase: Record<string, number>;
  maxReadsPerDatabase: number;
}

export function createReadBudget(maxReads: number) {
  let databaseReads = 0;
  const readsByDatabase: Record<string, number> = {
    "hikari-catalog-principal": 0,
    "hikari-entities": 0,
    "hikari-episodes": 0,
    "hikari-public-read": 0,
  };
  const consume = (database: keyof typeof readsByDatabase) => {
    if (databaseReads >= maxReads || readsByDatabase[database] >= MAX_DB_READS_PER_DATABASE) {
      throw new Error(`Limite de leitura atingido antes da consulta em ${database}. Leituras: ${databaseReads}/${maxReads}; por banco: ${JSON.stringify(readsByDatabase)}.`);
    }
    databaseReads += 1;
    readsByDatabase[database] += 1;
  };
  const wrap = (client: Client, database: keyof typeof readsByDatabase): Client =>
    new Proxy(client, {
      get(target, property, receiver) {
        if (property === "execute") {
          return (...args: unknown[]) => {
            consume(database);
            return Reflect.apply(target.execute, target, args);
          };
        }
        const value = Reflect.get(target, property, receiver) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as unknown as Client;
  return {
    wrap,
    snapshot: (kitsuRequests: number, maxKitsuRequests: number): KitsuDryRunBudgetUsage => ({
      kitsuRequests,
      maxKitsuRequests,
      databaseReads,
      maxDatabaseReads: maxReads,
      readsByDatabase: { ...readsByDatabase },
      maxReadsPerDatabase: MAX_DB_READS_PER_DATABASE,
    }),
  };
}

export async function executeKitsuIncrementalDryRun(
  options: KitsuDryRunCliOptions,
): Promise<KitsuIncrementalDryRunResult & { budgetUsage: KitsuDryRunBudgetUsage }> {
  validateFourDbTursoConfigs(readFourDbConfigs());
  const clients: FourDbReadOnlyClients = {};
  const readBudget = createReadBudget(options.maxDbReads);
  let kitsuRequests = 0;

  return runWithReadOnlyClients(clients, async () => {
    clients.catalogPrincipal = readBudget.wrap(requireTursoCatalogPrimaryClient(), "hikari-catalog-principal");
    clients.entities = readBudget.wrap(requireTursoEntitiesClient(), "hikari-entities");
    clients.episodes = readBudget.wrap(requireTursoEpisodesClient(), "hikari-episodes");
    clients.publicRead = readBudget.wrap(requireTursoPublicReadClient(), "hikari-public-read");

    const kitsuClient = new KitsuApiClient({
      maxRetries: 0,
      minDelayMs: 1_000,
      onRequest: () => {
        if (kitsuRequests >= options.maxKitsuRequests) {
          throw new Error(`Limite de requisições Kitsu atingido (${kitsuRequests}/${options.maxKitsuRequests}).`);
        }
        kitsuRequests += 1;
      },
    });

    const result = await runKitsuIncrementalDryRun({
      clients,
      kitsuClient,
      initialSinceIso: options.initialSinceIso,
      pageSize: options.pageSize,
      maxPages: options.maxPages,
    });
    assertKitsuDryRunInvariants(result);
    return { ...result, budgetUsage: readBudget.snapshot(kitsuRequests, options.maxKitsuRequests) };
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
      "  --page-size <n>        Registros por página (1-20; padrão: 5).",
      "  --max-pages <n>        Limite de páginas (somente 1).",
      "  --max-kitsu-requests <n> Máximo de chamadas HTTP incluindo retries (1-2; padrão: 2).",
      "  --max-db-reads <n>      Máximo de leituras SQL nos quatro bancos (1-24; padrão: 24).",
      "  Limite adicional: 6 leituras por banco; retries Kitsu desativados.",
      "  --help                 Exibe esta ajuda.",
      "",
      "Alternativa para o marco inicial: HIKARI_KITSU_INITIAL_SINCE.",
      "O runner nunca grava dados, checkpoints ou locks.",
      "",
    ].join("\n"),
  );
}

function printReport(result: KitsuIncrementalDryRunResult & { budgetUsage: KitsuDryRunBudgetUsage }): void {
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
    budgetUsage: result.budgetUsage,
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

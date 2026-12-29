import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { assertLegacyRealExecutionDisabled } from "../src/lib/kitsu-import/legacy-execution-guard";
import { resolve } from "node:path";
import { createClient, type Client } from "@libsql/client/web";
import { readTursoEntitiesConfig } from "../src/lib/turso-entities";
import {
  readTursoCatalogPrimaryConfig,
  readTursoEpisodesConfig,
  readTursoPublicReadConfig,
} from "../src/lib/turso-catalog";
import { verifyManifestAndRestoreEvidenceFiles } from "../src/lib/kitsu-import/backup-restore.server";
import { runKitsuFourDbImport } from "../src/lib/kitsu-import/importer.server";
import {
  KITSU_UNAVAILABLE_FIELDS,
  KITSU_UNRECONSTRUCTABLE_RELATIONS,
} from "../src/lib/kitsu-import/mapper";
import type { PlaybackSnapshot } from "../src/lib/kitsu-import/playback-preservation.server";
import {
  validateFourDbBackupManifest,
  type FourDbBackupManifest,
  type FourDbClients,
} from "../src/lib/kitsu-import/replace-content.server";
import type { KitsuImportCheckpoint } from "../src/lib/kitsu-import/types";

const ALLOWED_FLAGS = new Set([
  "--dry-run",
  "--execute",
  "--confirm",
  "--resume",
  "--skip-entities",
  "--skip-episodes",
  "--rebuild-public-read",
  "--save-checkpoint",
]);

const ALLOWED_VALUE_PREFIXES = [
  "--max-pages=",
  "--anime-ids=",
  "--checkpoint=",
  "--report=",
  "--playback-backup=",
  "--backup-manifest=",
] as const;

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

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  validateCliArgs(args);

  const execute = args.includes("--execute");
  assertLegacyRealExecutionDisabled("import-kitsu-four-db", execute);
  const confirm = args.includes("--confirm");
  const dryRun = !execute;
  const resume = args.includes("--resume");
  const skipEntities = args.includes("--skip-entities");
  const skipEpisodes = args.includes("--skip-episodes");
  const rebuildPublicRead = args.includes("--rebuild-public-read");
  const maxPagesRaw = parseArgValue(args, "--max-pages");
  let maxPages: number | undefined;
  if (maxPagesRaw !== undefined) {
    const parsed = Number(maxPagesRaw);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
      throw new Error(`Valor inválido para --max-pages: "${maxPagesRaw}". Use inteiro positivo.`);
    }
    maxPages = parsed;
  }

  const animeIdsRaw = parseArgValue(args, "--anime-ids");
  let animeIds: number[] | undefined;
  if (animeIdsRaw !== undefined) {
    const parts = animeIdsRaw.split(",").map((v) => v.trim());
    animeIds = parts.map((part) => {
      const n = Number(part);
      if (!part || !Number.isSafeInteger(n) || n <= 0) {
        throw new Error(`ID Kitsu inválido em --anime-ids: "${part}".`);
      }
      return n;
    });
  }

  // Carga definitiva exige o catálogo completo do Kitsu (bloqueia flags parciais em --execute)
  const partialFlags: string[] = [];
  if (skipEntities) partialFlags.push("--skip-entities");
  // --skip-episodes mantém a varredura completa do catálogo e é permitido em EXECUTE.
  if (maxPages !== undefined) partialFlags.push(`--max-pages=${maxPages}`);
  if (animeIds !== undefined) partialFlags.push("--anime-ids");

  if (!dryRun && partialFlags.length > 0) {
    throw new Error(
      `Importação real bloqueada: a carga definitiva exige o catálogo completo do Kitsu. Flags parciais não são permitidas com --execute: ${partialFlags.join(", ")}.`,
    );
  }

  const checkpointPath = parseArgValue(args, "--checkpoint") ?? ".kitsu-import-checkpoint.json";
  const reportPath = parseArgValue(args, "--report");
  const playbackBackupPath = parseArgValue(args, "--playback-backup");
  const backupManifestPath = parseArgValue(args, "--backup-manifest");
  let backupManifest: FourDbBackupManifest | null = null;
  let backupFilesVerified = false;

  if (!dryRun && !confirm) {
    throw new Error(
      "Importação real bloqueada: use --execute --confirm (o padrão é sempre --dry-run).",
    );
  }

  if (!dryRun) {
    if (!backupManifestPath) {
      throw new Error(
        "Importação real bloqueada: informe --backup-manifest=<arquivo> com os quatro backups verificados.",
      );
    }
    const { manifest, verification } = await verifyManifestAndRestoreEvidenceFiles(
      backupManifestPath,
      validateFourDbBackupManifest,
    );
    backupManifest = manifest;
    if (!verification.valid) {
      throw new Error(
        `Importação bloqueada antes de conectar aos bancos: ${verification.errors.join("; ")}`,
      );
    }
    backupFilesVerified = true;
  }

  let initialCheckpoint: KitsuImportCheckpoint | null = null;
  if (resume) {
    const absCheckpoint = resolve(checkpointPath);
    if (existsSync(absCheckpoint)) {
      initialCheckpoint = JSON.parse(
        readFileSync(absCheckpoint, "utf8"),
      ) as KitsuImportCheckpoint;
      if (!dryRun && initialCheckpoint.partial === true) {
        throw new Error(
          "Retomada bloqueada em --execute: o checkpoint fornecido é de uma execução parcial e não pode concluir uma carga definitiva.",
        );
      }
      console.log(
        `[kitsu-import] retomando checkpoint (${initialCheckpoint.processedAnimeIds.length} animes já processados).`,
      );
    }
  }

  let playbackSnapshot: PlaybackSnapshot | null = null;
  if (playbackBackupPath) {
    const absBackup = resolve(playbackBackupPath);
    if (!existsSync(absBackup)) {
      throw new Error(`Arquivo de backup de reprodução não encontrado: ${playbackBackupPath}`);
    }
    playbackSnapshot = JSON.parse(readFileSync(absBackup, "utf8")) as PlaybackSnapshot;
    console.log(
      `[kitsu-import] snapshot de reprodução carregado (${playbackSnapshot.episodes.length} episódios, ${playbackSnapshot.sources.length} fontes).`,
    );
  }

  const catalogCfg = readTursoCatalogPrimaryConfig();
  const entitiesCfg = readTursoEntitiesConfig();
  const episodesCfg = readTursoEpisodesConfig();
  const publicReadCfg = readTursoPublicReadConfig();

  if (!dryRun) {
    if (!catalogCfg.configured) throw new Error(`hikari-catalog não configurado (${catalogCfg.reason}).`);
    if (!entitiesCfg.configured) {
      throw new Error(`hikari-entities não configurado (${entitiesCfg.reason}).`);
    }
    if (!episodesCfg.configured) {
      throw new Error(`hikari-episodes não configurado (${episodesCfg.reason}).`);
    }
    if (!publicReadCfg.configured) {
      throw new Error(
        `hikari-public-read não configurado (${publicReadCfg.reason}). A reconstrução e validação são obrigatórias.`,
      );
    }
  }

  const clients: Partial<FourDbClients> = {};
  const opened: Client[] = [];

  try {
    if (catalogCfg.configured && catalogCfg.url && catalogCfg.authToken) {
      const c = createClient({
        url: toHttpLibsqlUrl(catalogCfg.url),
        authToken: catalogCfg.authToken,
      });
      clients.catalog = c;
      opened.push(c);
      console.log(`[kitsu-import] hikari-catalog conectado (${redactHost(catalogCfg.url)})`);
    }
    if (entitiesCfg.configured && entitiesCfg.url && entitiesCfg.authToken) {
      const c = createClient({
        url: toHttpLibsqlUrl(entitiesCfg.url),
        authToken: entitiesCfg.authToken,
      });
      clients.entities = c;
      opened.push(c);
      console.log(`[kitsu-import] hikari-entities conectado (${redactHost(entitiesCfg.url)})`);
    }
    if (episodesCfg.configured && episodesCfg.url && episodesCfg.authToken) {
      const c = createClient({
        url: toHttpLibsqlUrl(episodesCfg.url),
        authToken: episodesCfg.authToken,
      });
      clients.episodes = c;
      opened.push(c);
      console.log(`[kitsu-import] hikari-episodes conectado (${redactHost(episodesCfg.url)})`);
    }
    if (publicReadCfg.configured && publicReadCfg.url && publicReadCfg.authToken) {
      const c = createClient({
        url: toHttpLibsqlUrl(publicReadCfg.url),
        authToken: publicReadCfg.authToken,
      });
      clients.publicRead = c;
      opened.push(c);
      console.log(`[kitsu-import] hikari-public-read conectado (${redactHost(publicReadCfg.url)})`);
    }

    const report = await runKitsuFourDbImport({
      dryRun,
      confirm,
      animeIds,
      maxPages,
      skipEntities,
      skipEpisodes,
      rebuildPublicRead,
      initialCheckpoint,
      checkpointPath,
      playbackSnapshot,
      backupManifest,
      backupFilesVerified,
      dbClients: clients,
      onCheckpoint: (cp) => {
        if (!dryRun || args.includes("--save-checkpoint")) {
          writeFileSync(resolve(checkpointPath), JSON.stringify(cp, null, 2), "utf8");
        }
      },
      onLog: (msg) => console.log(msg),
    });

    if (reportPath) {
      writeFileSync(resolve(reportPath), JSON.stringify(report, null, 2), "utf8");
      console.log(`[kitsu-import] relatório salvo em ${reportPath}`);
    }

    console.log(
      JSON.stringify(
        {
          mode: report.mode,
          isPartial: report.isPartial,
          pagesFetched: report.pagesFetched,
          animesProcessed: report.animesProcessed,
          animesPending: report.animesPending,
          animesWithTruncatedPagination: report.animesWithTruncatedPagination,
          pendingAnimes: report.pendingAnimes,
          animesSkippedFromCheckpoint: report.animesSkippedFromCheckpoint,
          failedCount: report.failedAnimes.length,
          recoveredFailures: report.recoveredFailures,
          unrecoveredFailures: report.unrecoveredFailures,
          mutationsAttempted: report.mutationsAttempted,
          mutationsExecuted: report.mutationsExecuted,
          crossDatabaseAtomicity: report.crossDatabaseAtomicity,
          partialCommitState: report.partialCommitState,
          counts: report.counts,
          actualDbCounts: report.actualDbCounts,
          consistencyOk: report.consistencyOk,
          consistencyIssues: report.consistencyIssues,
          coverage: report.coverage,
          kitsuLimitations: {
            unavailableFromKitsu: [...KITSU_UNAVAILABLE_FIELDS],
            unreconstructableRelations: [...KITSU_UNRECONSTRUCTABLE_RELATIONS],
          },
          anomaliesCount: report.anomalies.length,
          playbackReassociation: report.playbackReassociation,
          orphanEpisodeSourceIds: report.orphanEpisodeSourceIds,
          publicReadPlanned: report.publicReadPlanned,
          publicReadReconciled: report.publicReadReconciled,
          publicReadConsistent: report.publicReadConsistent,
          publicReadConsistencyIssues: report.publicReadConsistencyIssues,
          ok: report.ok,
          blockingIssues: report.blockingIssues,
          completed: report.completed,
        },
        null,
        2,
      ),
    );

    if (!dryRun && (!report.ok || !report.completed)) {
      process.exitCode = 1;
    }
  } finally {
    for (const c of opened) {
      try {
        c.close();
      } catch {
        // ignore close errors
      }
    }
  }
}

main().catch((error) => {
  console.error(
    "[kitsu-import] falha:",
    error instanceof Error ? error.message : "erro desconhecido",
  );
  process.exitCode = 1;
});

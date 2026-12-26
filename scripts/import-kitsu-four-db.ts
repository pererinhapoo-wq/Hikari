import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { createClient, type Client } from "@libsql/client/web";
import { readTursoEntitiesConfig } from "../src/lib/turso-entities";
import {
  readTursoCatalogPrimaryConfig,
  readTursoEpisodesConfig,
  readTursoPublicReadConfig,
} from "../src/lib/turso-catalog";
import { runKitsuFourDbImport } from "../src/lib/kitsu-import/importer.server";
import type { FourDbClients } from "../src/lib/kitsu-import/replace-content.server";
import type { KitsuImportCheckpoint } from "../src/lib/kitsu-import/types";

function parseArgValue(prefix: string): string | undefined {
  const hit = process.argv.find((arg) => arg.startsWith(`${prefix}=`));
  return hit ? hit.slice(prefix.length + 1).trim() : undefined;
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
  const execute = process.argv.includes("--execute");
  const confirm = process.argv.includes("--confirm");
  const dryRun = !execute;
  const resume = process.argv.includes("--resume");
  const skipEntities = process.argv.includes("--skip-entities");
  const skipEpisodes = process.argv.includes("--skip-episodes");
  const rebuildPublicRead = process.argv.includes("--rebuild-public-read");
  const maxPagesRaw = parseArgValue("--max-pages");
  const maxPages = maxPagesRaw ? Number(maxPagesRaw) : undefined;
  const animeIdsRaw = parseArgValue("--anime-ids");
  const animeIds = animeIdsRaw
    ? animeIdsRaw
        .split(",")
        .map((v) => Number(v.trim()))
        .filter((n) => Number.isSafeInteger(n) && n > 0)
    : undefined;
  const checkpointPath = parseArgValue("--checkpoint") ?? ".kitsu-import-checkpoint.json";
  const reportPath = parseArgValue("--report");

  if (!dryRun && !confirm) {
    throw new Error(
      "Importação real bloqueada: use --execute --confirm (o padrão é sempre --dry-run).",
    );
  }

  let initialCheckpoint: KitsuImportCheckpoint | null = null;
  if (resume) {
    const absCheckpoint = resolve(checkpointPath);
    if (existsSync(absCheckpoint)) {
      initialCheckpoint = JSON.parse(
        readFileSync(absCheckpoint, "utf8"),
      ) as KitsuImportCheckpoint;
      console.log(
        `[kitsu-import] retomando checkpoint (${initialCheckpoint.processedAnimeIds.length} animes já processados).`,
      );
    }
  }

  const catalogCfg = readTursoCatalogPrimaryConfig();
  const entitiesCfg = readTursoEntitiesConfig();
  const episodesCfg = readTursoEpisodesConfig();
  const publicReadCfg = readTursoPublicReadConfig();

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
      maxPages: Number.isFinite(maxPages) && (maxPages as number) > 0 ? maxPages : undefined,
      skipEntities,
      skipEpisodes,
      rebuildPublicRead,
      initialCheckpoint,
      checkpointPath,
      dbClients: clients,
      onCheckpoint: (cp) => {
        if (!dryRun || process.argv.includes("--save-checkpoint")) {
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
          pagesFetched: report.pagesFetched,
          animesProcessed: report.animesProcessed,
          animesSkippedFromCheckpoint: report.animesSkippedFromCheckpoint,
          failedCount: report.failedAnimes.length,
          mutationsAttempted: report.mutationsAttempted,
          mutationsExecuted: report.mutationsExecuted,
          counts: report.counts,
          coverage: report.coverage,
          anomaliesCount: report.anomalies.length,
          publicReadPlanned: report.publicReadPlanned,
          publicReadReconciled: report.publicReadReconciled,
          completed: report.completed,
        },
        null,
        2,
      ),
    );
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

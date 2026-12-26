import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { createClient, type Client } from "@libsql/client/web";
import { readTursoEntitiesConfig } from "../src/lib/turso-entities";
import {
  readTursoCatalogPrimaryConfig,
  readTursoEpisodesConfig,
  readTursoPublicReadConfig,
} from "../src/lib/turso-catalog";
import {
  replaceFourDbContent,
  type FourDbClients,
  type ManagedTursoDbName,
} from "../src/lib/kitsu-import/replace-content.server";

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

const VALID_DBS: ManagedTursoDbName[] = [
  "hikari-catalog",
  "hikari-entities",
  "hikari-episodes",
  "hikari-public-read",
];

async function main(): Promise<void> {
  const execute = process.argv.includes("--execute");
  const confirm = process.argv.includes("--confirm");
  const targetConfirm = parseArgValue("--target-confirm") ?? "";
  const clearPlaybackSources = process.argv.includes("--clear-playback-sources");
  const clearLegacyCatalogEntities = process.argv.includes("--clear-legacy-catalog-entities");
  const clearSyncState = process.argv.includes("--clear-sync-state");
  const onlyRaw = parseArgValue("--only");
  const reportPath = parseArgValue("--report");

  const only = onlyRaw
    ? onlyRaw
        .split(",")
        .map((v) => v.trim() as ManagedTursoDbName)
        .filter((v) => VALID_DBS.includes(v))
    : undefined;

  if (execute && (!confirm || targetConfirm !== "FOUR_DBS")) {
    throw new Error(
      "Limpeza real bloqueada: exige --execute --confirm --target-confirm=FOUR_DBS. O padrão é --dry-run.",
    );
  }

  const catalogCfg = readTursoCatalogPrimaryConfig();
  const entitiesCfg = readTursoEntitiesConfig();
  const episodesCfg = readTursoEpisodesConfig();
  const publicReadCfg = readTursoPublicReadConfig();

  const clients: Partial<FourDbClients> = {};
  const opened: Client[] = [];

  try {
    const connectIfNeeded = (
      dbName: ManagedTursoDbName,
      cfg: { configured: boolean; url?: string; authToken?: string; reason: string },
      assign: (client: Client) => void,
    ) => {
      if (only && !only.includes(dbName)) return;
      if (!cfg.configured || !cfg.url || !cfg.authToken) {
        throw new Error(`${dbName}: credenciais ausentes ou inválidas (${cfg.reason}).`);
      }
      const client = createClient({
        url: toHttpLibsqlUrl(cfg.url),
        authToken: cfg.authToken,
      });
      assign(client);
      opened.push(client);
      console.log(`[replace-turso-content] ${dbName} conectado (${redactHost(cfg.url)})`);
    };

    connectIfNeeded("hikari-catalog", catalogCfg, (c) => {
      clients.catalog = c;
    });
    connectIfNeeded("hikari-entities", entitiesCfg, (c) => {
      clients.entities = c;
    });
    connectIfNeeded("hikari-episodes", episodesCfg, (c) => {
      clients.episodes = c;
    });
    connectIfNeeded("hikari-public-read", publicReadCfg, (c) => {
      clients.publicRead = c;
    });

    const report = await replaceFourDbContent(clients, {
      dryRun: !execute,
      confirm,
      targetConfirm,
      only,
      preservePlaybackSources: !clearPlaybackSources,
      clearLegacyCatalogEntities,
      clearSyncState,
    });

    if (reportPath) {
      writeFileSync(resolve(reportPath), JSON.stringify(report, null, 2), "utf8");
      console.log(`[replace-turso-content] relatório salvo em ${reportPath}`);
    }

    console.log(JSON.stringify(report, null, 2));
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
    "[replace-turso-content] falha:",
    error instanceof Error ? error.message : "erro desconhecido",
  );
  process.exitCode = 1;
});

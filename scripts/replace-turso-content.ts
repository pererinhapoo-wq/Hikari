import { writeFileSync } from "node:fs";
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
import {
  ALL_MANAGED_TURSO_DBS,
  parseAndValidateTargetDbs,
  replaceFourDbContent,
  validateFourDbBackupManifest,
  type FourDbBackupManifest,
  type FourDbClients,
  type ManagedTursoDbName,
  type ReplaceStrategy,
} from "../src/lib/kitsu-import/replace-content.server";

const ALLOWED_FLAGS = new Set([
  "--dry-run",
  "--execute",
  "--confirm",
  "--clear-playback-sources",
  "--clear-legacy-catalog-entities",
  "--clear-sync-state",
  "--preserve-playback-sources",
]);

const ALLOWED_VALUE_PREFIXES = [
  "--mode=",
  "--target-confirm=",
  "--only=",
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
  return hit.slice(prefix.length + 1).trim();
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
  assertLegacyRealExecutionDisabled("replace-turso-content", execute);
  const confirm = args.includes("--confirm");
  const modeRaw = parseArgValue(args, "--mode") ?? "full-replace";
  if (modeRaw !== "full-replace" && modeRaw !== "safe-reconcile") {
    throw new Error(
      `Valor inválido para --mode: "${modeRaw}". Use "full-replace" ou "safe-reconcile".`,
    );
  }
  const strategy: ReplaceStrategy =
    modeRaw === "full-replace" ? "full_content_replacement" : "safe_reconciliation";

  const targetConfirm = parseArgValue(args, "--target-confirm") ?? "";
  const preservePlaybackExplicit = args.includes("--preserve-playback-sources");
  const clearPlaybackExplicit = args.includes("--clear-playback-sources");
  if (preservePlaybackExplicit && clearPlaybackExplicit) {
    throw new Error(
      "Não é permitido combinar --preserve-playback-sources com --clear-playback-sources.",
    );
  }
  const preservePlaybackSources =
    strategy === "full_content_replacement"
      ? preservePlaybackExplicit
      : !clearPlaybackExplicit;
  const clearLegacyCatalogEntities =
    strategy === "full_content_replacement"
      ? true
      : args.includes("--clear-legacy-catalog-entities");
  const clearSyncState = args.includes("--clear-sync-state");

  const onlyRaw = parseArgValue(args, "--only");
  const reportPath = parseArgValue(args, "--report");
  const playbackBackupPath = parseArgValue(args, "--playback-backup");
  const backupManifestPath = parseArgValue(args, "--backup-manifest");

  if (reportPath !== undefined && !reportPath) {
    throw new Error('Parâmetro "--report=" não pode ser vazio.');
  }
  if (playbackBackupPath !== undefined && !playbackBackupPath) {
    throw new Error('Parâmetro "--playback-backup=" não pode ser vazio.');
  }
  if (backupManifestPath !== undefined && !backupManifestPath) {
    throw new Error('Parâmetro "--backup-manifest=" não pode ser vazio.');
  }

  // Rejeita --only vazio ou com qualquer banco inválido (NUNCA interpreta como "todos os bancos").
  const only: ManagedTursoDbName[] | undefined =
    onlyRaw !== undefined
      ? parseAndValidateTargetDbs(
          onlyRaw.length === 0 ? [] : onlyRaw.split(",").map((v) => v.trim()),
        )
      : undefined;

  if (
    execute &&
    strategy === "full_content_replacement" &&
    only &&
    only.length !== ALL_MANAGED_TURSO_DBS.length
  ) {
    throw new Error(
      "Limpeza integral real bloqueada: --only parcial não é permitido em --mode=full-replace --execute. Os quatro bancos devem ser limpos em conjunto.",
    );
  }

  if (execute && (!confirm || targetConfirm !== "FOUR_DBS")) {
    throw new Error(
      "Limpeza real bloqueada: exige --execute --confirm --target-confirm=FOUR_DBS. O padrão é --dry-run.",
    );
  }

  let backupManifest: FourDbBackupManifest | null = null;
  let backupFilesVerified = false;
  if (execute && !backupManifestPath) {
    throw new Error("Execução real bloqueada: informe --backup-manifest=<arquivo>.");
  }
  if (backupManifestPath) {
    const { manifest, verification } = await verifyManifestAndRestoreEvidenceFiles(
      backupManifestPath,
      validateFourDbBackupManifest,
    );
    backupManifest = manifest;
    if (!verification.valid) {
      throw new Error(
        `Execução bloqueada antes de conectar aos bancos: ${verification.errors.join("; ")}`,
      );
    }
    backupFilesVerified = true;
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
      strategy,
      dryRun: !execute,
      confirm,
      targetConfirm,
      only,
      preservePlaybackSources,
      clearLegacyCatalogEntities,
      clearSyncState,
      backupManifest,
      backupFilesVerified,
    });

    if (playbackBackupPath && report.playbackSnapshot) {
      writeFileSync(
        resolve(playbackBackupPath),
        JSON.stringify(report.playbackSnapshot, null, 2),
        "utf8",
      );
      console.log(
        `[replace-turso-content] snapshot de reprodução salvo em ${playbackBackupPath}`,
      );
    }

    if (reportPath) {
      writeFileSync(resolve(reportPath), JSON.stringify(report, null, 2), "utf8");
      console.log(`[replace-turso-content] relatório salvo em ${reportPath}`);
    }

    console.log(JSON.stringify(report, null, 2));
    if (report.haltedOnError) {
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
    "[replace-turso-content] falha:",
    error instanceof Error ? error.message : "erro desconhecido",
  );
  process.exitCode = 1;
});

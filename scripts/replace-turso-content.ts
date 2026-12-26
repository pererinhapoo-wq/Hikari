import { createHash } from "node:crypto";
import { createReadStream, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createClient, type Client } from "@libsql/client/web";
import { readTursoEntitiesConfig } from "../src/lib/turso-entities";
import {
  readTursoCatalogPrimaryConfig,
  readTursoEpisodesConfig,
  readTursoPublicReadConfig,
} from "../src/lib/turso-catalog";
import {
  parseAndValidateTargetDbs,
  replaceFourDbContent,
  validateFourDbBackupManifest,
  type FourDbBackupManifest,
  type FourDbClients,
  type ManagedTursoDbName,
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

async function sha256File(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest("hex");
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
  const confirm = args.includes("--confirm");
  const targetConfirm = parseArgValue(args, "--target-confirm") ?? "";
  const clearPlaybackSources = args.includes("--clear-playback-sources");
  const clearLegacyCatalogEntities = args.includes("--clear-legacy-catalog-entities");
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

  let backupManifest: FourDbBackupManifest | null = null;
  let backupFilesVerified = false;
  if (execute && !backupManifestPath) {
    throw new Error("Execução real bloqueada: informe --backup-manifest=<arquivo>.");
  }
  if (backupManifestPath) {
    const absManifest = resolve(backupManifestPath);
    if (!existsSync(absManifest)) {
      throw new Error(`Manifesto de backup não encontrado: ${backupManifestPath}`);
    }
    backupManifest = JSON.parse(readFileSync(absManifest, "utf8")) as FourDbBackupManifest;
    const validation = validateFourDbBackupManifest(backupManifest);
    if (!validation.valid) throw new Error(`Manifesto de backup inválido: ${validation.errors.join("; ")}`);
    if (execute) {
      const verificationErrors: string[] = [];
      for (const entry of backupManifest.entries) {
        const dumpPath = resolve(dirname(absManifest), entry.location);
        const evidencePath = resolve(dirname(absManifest), entry.restoreEvidenceLocation);
        for (const [kind, filePath, expected] of [
          ["dump", dumpPath, entry.checksum],
          ["restore evidence", evidencePath, entry.restoreEvidenceChecksum],
        ] as const) {
          if (!existsSync(filePath) || !statSync(filePath).isFile() || statSync(filePath).size <= 0) {
            verificationErrors.push(`${entry.db}: ${kind} ausente/vazio (${filePath})`);
            continue;
          }
          const actual = await sha256File(filePath);
          if (actual.toLowerCase() !== expected.trim().toLowerCase()) {
            verificationErrors.push(`${entry.db}: SHA-256 divergente para ${kind} (${filePath})`);
          }
        }
      }
      if (verificationErrors.length > 0) {
        throw new Error(`Execução bloqueada antes de conectar aos bancos: ${verificationErrors.join("; ")}`);
      }
      backupFilesVerified = true;
    }
  }

  // Rejeita --only vazio ou com qualquer banco inválido (NUNCA interpreta como "todos os bancos").
  const only: ManagedTursoDbName[] | undefined =
    onlyRaw !== undefined
      ? parseAndValidateTargetDbs(
          onlyRaw.length === 0 ? [] : onlyRaw.split(",").map((v) => v.trim()),
        )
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
        `[replace-turso-content] backup de reprodução salvo em ${playbackBackupPath}`,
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

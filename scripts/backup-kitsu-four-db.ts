import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { createClient, type Client } from "@libsql/client/web";
import { readTursoEntitiesConfig } from "../src/lib/turso-entities";
import {
  readTursoCatalogPrimaryConfig,
  readTursoEpisodesConfig,
  readTursoPublicReadConfig,
} from "../src/lib/turso-catalog";
import { assertTursoUrlMatchesDatabase, normalizeTursoTargetUrl } from "../src/lib/kitsu-import/turso-target-identity";
import {
  BACKUP_DB_ORDER,
  createAndVerifyFourDbBackups,
  verifyManifestAndRestoreEvidenceFiles,
} from "../src/lib/kitsu-import/backup-restore.server";
import {
  validateFourDbBackupManifest,
  type FourDbClients,
  type ManagedTursoDbName,
} from "../src/lib/kitsu-import/replace-content.server";

const ALLOWED_FLAGS = new Set(["--dry-run", "--execute"]);
const ALLOWED_VALUE_PREFIXES = ["--output-dir=", "--batch-id=", "--verify-only="] as const;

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

  const verifyOnlyPath = parseArgValue(args, "--verify-only");
  if (verifyOnlyPath) {
    const { verification } = await verifyManifestAndRestoreEvidenceFiles(
      verifyOnlyPath,
      validateFourDbBackupManifest,
    );
    console.log(
      JSON.stringify(
        {
          mode: "VERIFY_ONLY",
          manifestPath: resolve(verifyOnlyPath),
          valid: verification.valid,
          verifiedDbs: verification.verifiedDbs,
          missingDbs: verification.missingDbs,
          errors: verification.errors,
        },
        null,
        2,
      ),
    );
    if (!verification.valid) {
      process.exitCode = 1;
    }
    return;
  }

  const execute = args.includes("--execute");
  const outputDir = parseArgValue(args, "--output-dir") ?? "./backups/kitsu-four-db";
  const batchId = parseArgValue(args, "--batch-id");

  const configs: Record<
    ManagedTursoDbName,
    { configured: boolean; url?: string; authToken?: string; reason: string }
  > = {
    "hikari-catalog": readTursoCatalogPrimaryConfig(),
    "hikari-entities": readTursoEntitiesConfig(),
    "hikari-episodes": readTursoEpisodesConfig(),
    "hikari-public-read": readTursoPublicReadConfig(),
  };

  const missingCreds = BACKUP_DB_ORDER.filter(
    (db) => !configs[db].configured || !configs[db].url || !configs[db].authToken,
  );

  const logicalTargetByBackupDb: Record<ManagedTursoDbName, string> = {
    "hikari-catalog": "hikari-catalog-principal",
    "hikari-entities": "hikari-entities",
    "hikari-episodes": "hikari-episodes",
    "hikari-public-read": "hikari-public-read",
  };
  const targetIdentities = {} as Record<ManagedTursoDbName, {
    logicalDatabase: string;
    hostname: string;
    canonicalUrlSha256: string;
  }>;
  const targetIdentityErrors: string[] = [];
  for (const db of BACKUP_DB_ORDER) {
    const cfg = configs[db];
    if (!cfg.url) continue;
    try {
      const logicalDatabase = logicalTargetByBackupDb[db];
      assertTursoUrlMatchesDatabase(cfg.url, logicalDatabase);
      const canonicalUrl = normalizeTursoTargetUrl(cfg.url);
      targetIdentities[db] = {
        logicalDatabase,
        hostname: new URL(canonicalUrl).hostname,
        canonicalUrlSha256: createHash("sha256").update(canonicalUrl, "utf8").digest("hex"),
      };
    } catch (error) {
      targetIdentityErrors.push(
        error instanceof Error ? error.message : `Identidade inválida para ${db}.`,
      );
    }
  }

  if (!execute) {
    console.log(
      JSON.stringify(
        {
          mode: "DRY_RUN",
          outputDir: resolve(outputDir),
          requiredDatabases: [...BACKUP_DB_ORDER],
          configuredDatabases: BACKUP_DB_ORDER.filter((db) => !missingCreds.includes(db)),
          missingCredentials: missingCreds.map((db) => ({
            db,
            reason: configs[db].reason,
          })),
          ok: missingCreds.length === 0 && targetIdentityErrors.length === 0,
          targetIdentityErrors,
          note: "Nenhum dump foi gerado (padrão --dry-run). Use --execute para gerar os 4 dumps, restaurar em SQLite isolado e emitir o manifesto verificável.",
        },
        null,
        2,
      ),
    );
    // A credential-free local dry-run is informational; the workflow separately
    // enforces presence of all eight secrets before invoking this preflight.
    // Invalid configured target URLs must still fail before any client is opened.
    if (targetIdentityErrors.length > 0) {
      process.exitCode = 1;
    }
    return;
  }

  if (missingCreds.length > 0) {
    throw new Error(
      `Credenciais ausentes para gerar backup completo dos 4 bancos: ${missingCreds
        .map((db) => `${db} (${configs[db].reason})`)
        .join(", ")}.`,
    );
  }
  if (targetIdentityErrors.length > 0 || Object.keys(targetIdentities).length !== BACKUP_DB_ORDER.length) {
    throw new Error(`Identidade dos quatro destinos rejeitada antes de abrir conexões: ${targetIdentityErrors.join("; ")}`);
  }

  const opened: Client[] = [];
  try {
    const clients = {} as FourDbClients;
    const assign = (db: ManagedTursoDbName, client: Client) => {
      if (db === "hikari-catalog") clients.catalog = client;
      if (db === "hikari-entities") clients.entities = client;
      if (db === "hikari-episodes") clients.episodes = client;
      if (db === "hikari-public-read") clients.publicRead = client;
    };

    for (const db of BACKUP_DB_ORDER) {
      const cfg = configs[db];
      const client = createClient({
        url: toHttpLibsqlUrl(cfg.url!),
        authToken: cfg.authToken!,
      });
      opened.push(client);
      assign(db, client);
      console.log(`[backup-kitsu-four-db] ${db} conectado somente leitura (${redactHost(cfg.url!)})`);
    }

    const result = await createAndVerifyFourDbBackups(clients, {
      outputDir,
      batchId,
      targetIdentities,
      onLog: (msg) => console.log(msg),
    });

    console.log(
      JSON.stringify(
        {
          mode: "EXECUTE",
          ok: result.ok,
          batchId: result.batchId,
          outputDir: result.outputDir,
          manifestPath: result.manifestPath,
          reportPath: result.reportPath,
          errors: result.errors,
          databases: result.evidences.map((e) => ({
            db: e.db,
            integrityVerified: e.integrityVerified,
            dumpChecksum: e.dumpChecksum,
            migrationsPresent: e.migrationsPresent,
            rowCountsMatch: e.rowCountsMatch,
            fts5Ok: e.fts5Integrity.ok,
            tableCount: e.tables.length,
          })),
        },
        null,
        2,
      ),
    );

    if (!result.ok) {
      process.exitCode = 1;
    }
  } finally {
    for (const c of opened) {
      try {
        c.close();
      } catch {
        // ignore close error
      }
    }
  }
}

main().catch((error) => {
  console.error(
    "[backup-kitsu-four-db] falha:",
    error instanceof Error ? error.message : "erro desconhecido",
  );
  process.exitCode = 1;
});

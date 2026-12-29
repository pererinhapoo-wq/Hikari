import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

type JsonRecord = Record<string, unknown>;

const REQUIRED_DATABASES = [
  "hikari-catalog-principal",
  "hikari-entities",
  "hikari-episodes",
  "hikari-public-read",
] as const;

function parseArgs(argv: string[]): Record<string, string> {
  const values: Record<string, string> = {};
  for (const arg of argv) {
    if (!arg.startsWith("--")) continue;
    const index = arg.indexOf("=");
    if (index > 2) values[arg.slice(2, index)] = arg.slice(index + 1);
  }
  return values;
}

function listFiles(root: string): string[] {
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const path = join(root, entry.name);
    return entry.isDirectory() ? listFiles(path) : [path];
  });
}

function readJson(path: string): JsonRecord {
  const value = JSON.parse(readFileSync(path, "utf8")) as unknown;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`JSON inválido: ${path}`);
  }
  return value as JsonRecord;
}

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`Campo obrigatório ausente: ${label}`);
  }
  return value;
}

function requiredCounts(value: unknown, label: string): Record<string, number> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Contagens ausentes em ${label}`);
  }
  const counts: Record<string, number> = {};
  for (const [table, count] of Object.entries(value as Record<string, unknown>)) {
    if (!Number.isSafeInteger(count) || Number(count) < 0) {
      throw new Error(`Contagem inválida em ${label}.${table}`);
    }
    counts[table] = Number(count);
  }
  if (Object.keys(counts).length === 0) throw new Error(`Nenhuma contagem em ${label}`);
  return counts;
}

function findUnique(files: string[], predicate: (path: string) => boolean, label: string): string {
  const matches = files.filter(predicate);
  if (matches.length !== 1) {
    throw new Error(`Esperado exatamente um ${label}; encontrados: ${matches.length}`);
  }
  return matches[0];
}

function verifyRestoreEvidence(
  files: string[],
  expectedDb: string,
): { sha256: string; evidenceSha256: string; targetHostname: string; verifiedAt: string; counts: Record<string, number>; restorePath: string } {
  const restorePath = findUnique(
    files,
    (path) => path.endsWith(".restore.json") && basename(path).includes(expectedDb),
    `evidência de restauração para ${expectedDb}`,
  );
  const evidence = readJson(restorePath);
  if (evidence.db !== expectedDb) {
    throw new Error(`Banco inesperado em ${restorePath}: ${String(evidence.db)}`);
  }
  const targetHostname = requiredString(evidence.targetHostname, `${restorePath}.targetHostname`).toLowerCase();
  if (!targetHostname.endsWith(".turso.io") || (targetHostname !== expectedDb && !targetHostname.startsWith(`${expectedDb}-`))) {
    throw new Error(`Hostname de destino inválido para ${expectedDb}: ${targetHostname}`);
  }
  if (
    evidence.integrityVerified !== true ||
    evidence.rowCountsMatch !== true ||
    evidence.sqliteIntegrityCheck !== "ok" ||
    evidence.migrationsPresent !== true
  ) {
    throw new Error(`Evidência de restauração não aprovada para ${expectedDb}: ${restorePath}`);
  }

  const dumpName = requiredString(evidence.dumpLocation, `${restorePath}.dumpLocation`);
  const dumpPath = findUnique(files, (path) => basename(path) === basename(dumpName), `dump SQL para ${expectedDb}`);
  const dumpSha = sha256File(dumpPath);
  const expectedSha = requiredString(evidence.dumpChecksum, `${restorePath}.dumpChecksum`);
  if (dumpSha.toLowerCase() !== expectedSha.toLowerCase()) {
    throw new Error(`SHA-256 do dump não confere para ${expectedDb}`);
  }

  const backupManifestPath = findUnique(
    files,
    (path) => {
      if (!basename(path).endsWith("manifest.json")) return false;
      try {
        const value = readJson(path);
        return Array.isArray(value.entries) && (value.entries as JsonRecord[]).some((entry) => entry.db === expectedDb);
      } catch {
        return false;
      }
    },
    `manifesto completo de backup para ${expectedDb}`,
  );
  const backupManifest = readJson(backupManifestPath);
  const entries = backupManifest.entries as JsonRecord[];
  const distinctManifestDbs = new Set(entries.map((entry) => entry.db));
  if (backupManifest.version !== 1 || entries.length !== REQUIRED_DATABASES.length || distinctManifestDbs.size !== REQUIRED_DATABASES.length) {
    throw new Error("Manifesto genérico de backup não contém exatamente quatro bancos únicos.");
  }
  const manifestEntry = entries.find((entry) => entry.db === expectedDb);
  if (!manifestEntry) throw new Error(`Entrada de manifesto ausente para ${expectedDb}`);
  const evidenceSha256 = sha256File(restorePath);
  if (String(manifestEntry.targetHostname ?? "").toLowerCase() !== targetHostname ||
      String(manifestEntry.checksum ?? "").toLowerCase() !== dumpSha.toLowerCase() ||
      String(manifestEntry.restoreEvidenceLocation ?? "") !== basename(restorePath) ||
      String(manifestEntry.restoreEvidenceChecksum ?? "").toLowerCase() !== evidenceSha256.toLowerCase()) {
    throw new Error(`Manifesto completo não vincula corretamente dump/evidência/hostname de ${expectedDb}`);
  }

  return {
    sha256: dumpSha,
    evidenceSha256,
    targetHostname,
    verifiedAt: requiredString(evidence.restoreVerifiedAt, `${restorePath}.restoreVerifiedAt`),
    counts: requiredCounts(evidence.sourceRowCounts, `${restorePath}.sourceRowCounts`),
    restorePath,
  };
}

function verifyCatalogManifest(files: string[]): {
  sha256: string;
  evidenceSha256: string;
  targetHostname: string;
  verifiedAt: string;
  counts: Record<string, number>;
  restorePath: string;
} {
  // The backup artifact uses a timestamped "<batchId>-manifest.json" name,
  // while fixtures and future packaging may use a generic "manifest.json".
  // Identify the manifest by its declared database, not by a filename convention.
  const manifestPath = findUnique(
    files,
    (path) => {
      if (!basename(path).endsWith("manifest.json")) return false;
      try {
        return readJson(path).database === "hikari-catalog-principal";
      } catch {
        return false;
      }
    },
    "manifest do backup Catalog Principal",
  );
  const manifest = readJson(manifestPath);
  if (manifest.database !== "hikari-catalog-principal") {
    throw new Error("Manifesto não pertence ao hikari-catalog-principal.");
  }
  const targetHostname = requiredString(manifest.targetHostname, "Catalog Principal targetHostname").toLowerCase();
  if (!targetHostname.endsWith(".turso.io") || (targetHostname !== "hikari-catalog-principal" && !targetHostname.startsWith("hikari-catalog-principal-"))) {
    throw new Error(`Hostname do manifesto não identifica hikari-catalog-principal: ${targetHostname}`);
  }
  const restore = manifest.restoreEvidence as JsonRecord | undefined;
  if (!restore || restore.integrityVerified !== true) {
    throw new Error("Manifesto do Catalog Principal não contém restauração íntegra.");
  }

  const evidencePath = findUnique(files, (path) => basename(path) === String(restore.file), "evidência de restauração do Catalog Principal");
  const evidenceSha = sha256File(evidencePath);
  if (evidenceSha.toLowerCase() !== requiredString(restore.sha256, "restoreEvidence.sha256").toLowerCase()) {
    throw new Error("SHA-256 da evidência do Catalog Principal não confere.");
  }

  const evidence = readJson(evidencePath);
  if (evidence.targetHostname !== targetHostname) {
    throw new Error("Hostname do backup Catalog Principal diverge da evidência de restauração.");
  }
  if (
    evidence.db !== "hikari-catalog" ||
    evidence.integrityVerified !== true ||
    evidence.rowCountsMatch !== true ||
    evidence.sqliteIntegrityCheck !== "ok" ||
    evidence.migrationsPresent !== true
  ) {
    throw new Error("Evidência de restauração do Catalog Principal não aprovada.");
  }
  const fts = evidence.fts5Integrity as JsonRecord | undefined;
  if (!fts || fts.ok !== true || fts.tablePresent !== true) {
    throw new Error("FTS5 do Catalog Principal não foi verificado como íntegro.");
  }

  const dump = manifest.dump as JsonRecord | undefined;
  if (!dump) throw new Error("Manifesto do Catalog Principal sem referência ao dump.");
  const dumpPath = findUnique(files, (path) => basename(path) === String(dump.file), "dump SQL do Catalog Principal");
  const dumpSha = sha256File(dumpPath);
  if (dumpSha.toLowerCase() !== requiredString(dump.sha256, "dump.sha256").toLowerCase()) {
    throw new Error("SHA-256 do dump do Catalog Principal não confere.");
  }
  const counts = requiredCounts(evidence.sourceRowCounts, "Catalog Principal sourceRowCounts");
  const manifestCounts = requiredCounts(manifest.rowCounts, "Catalog Principal manifest.rowCounts");
  if (JSON.stringify(Object.entries(counts).sort()) !== JSON.stringify(Object.entries(manifestCounts).sort())) {
    throw new Error("Contagens do manifesto e da evidência do Catalog Principal divergem.");
  }

  return {
    sha256: dumpSha,
    evidenceSha256: evidenceSha,
    targetHostname,
    verifiedAt: requiredString(evidence.restoreVerifiedAt, "restoreVerifiedAt"),
    counts,
    restorePath: evidencePath,
  };
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const catalogDir = resolve(requiredString(args["catalog-backup"], "--catalog-backup"));
  const otherDir = resolve(requiredString(args["other-backups"], "--other-backups"));
  const outputCounts = resolve(requiredString(args["output-counts"], "--output-counts"));
  const outputManifest = resolve(requiredString(args["output-manifest"], "--output-manifest"));

  const catalogFiles = listFiles(catalogDir);
  const otherFiles = listFiles(otherDir);
  const verified = {
    "hikari-catalog-principal": verifyCatalogManifest(catalogFiles),
    "hikari-entities": verifyRestoreEvidence(otherFiles, "hikari-entities"),
    "hikari-episodes": verifyRestoreEvidence(otherFiles, "hikari-episodes"),
    "hikari-public-read": verifyRestoreEvidence(otherFiles, "hikari-public-read"),
  } satisfies Record<(typeof REQUIRED_DATABASES)[number], {
    sha256: string; evidenceSha256: string; targetHostname: string; verifiedAt: string; counts: Record<string, number>; restorePath: string;
  }>;
  if (new Set(Object.values(verified).map((entry) => entry.targetHostname)).size !== REQUIRED_DATABASES.length) {
    throw new Error("Os hostnames dos quatro bancos do backup não são distintos.");
  }

  const existingCounts: Record<string, number> = {};
  for (const db of REQUIRED_DATABASES) {
    for (const [table, count] of Object.entries(verified[db].counts)) {
      existingCounts[`${db}.${table}`] = count;
    }
  }

  const verifiedAt = Object.values(verified).map((entry) => entry.verifiedAt).sort().at(-1)!;
  const backupManifest = {
    version: 1,
    verifiedAt,
    generatedAt: new Date().toISOString(),
    dbs: Object.fromEntries(REQUIRED_DATABASES.map((db) => [
      db,
      { sha256: verified[db].sha256, evidenceSha256: verified[db].evidenceSha256, targetHostname: verified[db].targetHostname, verifiedAt: verified[db].verifiedAt, rowCounts: verified[db].counts, verified: true, evidence: basename(verified[db].restorePath) },
    ])),
    scope: "Quatro bancos Hikari; Catalog Principal do backup exclusivo mais recente e os outros três bancos das evidências individuais verificadas.",
  };

  mkdirSync(dirname(outputCounts), { recursive: true });
  mkdirSync(dirname(outputManifest), { recursive: true });
  writeFileSync(outputCounts, `${JSON.stringify(existingCounts, null, 2)}\n`, "utf8");
  writeFileSync(outputManifest, `${JSON.stringify(backupManifest, null, 2)}\n`, "utf8");
  process.stdout.write(`${JSON.stringify({
    ok: true,
    databasesVerified: REQUIRED_DATABASES.length,
    existingCountKeys: Object.keys(existingCounts).length,
    outputCounts,
    outputManifest,
    backupManifest,
  }, null, 2)}\n`);
}

main();

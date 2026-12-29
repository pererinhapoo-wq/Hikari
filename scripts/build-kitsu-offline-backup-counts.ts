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
const BACKUP_DB_BY_TARGET: Record<(typeof REQUIRED_DATABASES)[number], string> = {
  "hikari-catalog-principal": "hikari-catalog",
  "hikari-entities": "hikari-entities",
  "hikari-episodes": "hikari-episodes",
  "hikari-public-read": "hikari-public-read",
};
const MAX_BACKUP_AGE_MS = 24 * 60 * 60 * 1000;
const SHA256 = /^[a-f0-9]{64}$/i;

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
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`JSON inválido: ${path}`);
  return value as JsonRecord;
}
function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}
function requiredString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new Error(`Campo obrigatório ausente: ${label}`);
  return value;
}
function requiredCounts(value: unknown, label: string): Record<string, number> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Contagens ausentes em ${label}`);
  const counts: Record<string, number> = {};
  for (const [table, count] of Object.entries(value as JsonRecord)) {
    if (!Number.isSafeInteger(count) || Number(count) < 0) throw new Error(`Contagem inválida em ${label}.${table}`);
    counts[table] = Number(count);
  }
  if (!Object.keys(counts).length) throw new Error(`Nenhuma contagem em ${label}`);
  return counts;
}
function findUnique(files: string[], predicate: (path: string) => boolean, label: string): string {
  const matches = files.filter(predicate);
  if (matches.length !== 1) throw new Error(`Esperado exatamente um ${label}; encontrados: ${matches.length}`);
  return matches[0];
}
function assertSafeArtifactName(value: unknown, label: string): string {
  const name = requiredString(value, label);
  if (basename(name) !== name || name === "." || name === "..") throw new Error(`Caminho inseguro no manifesto: ${label}`);
  return name;
}
function assertFreshTimestamp(value: unknown, label: string, now: number): string {
  const timestamp = requiredString(value, label);
  const ms = Date.parse(timestamp);
  if (!Number.isFinite(ms) || ms > now + 5 * 60_000 || now - ms > MAX_BACKUP_AGE_MS) {
    throw new Error(`${label} inválido, futuro ou com mais de 24 horas; gere um novo backup completo dos quatro bancos.`);
  }
  return timestamp;
}
function assertTargetHostname(hostnameValue: unknown, logicalDb: string): string {
  const hostname = requiredString(hostnameValue, `${logicalDb}.targetHostname`).toLowerCase();
  const labels = hostname.split(".");
  if (
    labels.length !== 3 ||
    labels[1] !== "turso" ||
    labels[2] !== "io" ||
    !(labels[0] === logicalDb || labels[0].startsWith(`${logicalDb}-`))
  ) {
    throw new Error(`Hostname do backup não identifica o destino lógico ${logicalDb}.`);
  }
  return hostname;
}
function countsEqual(a: Record<string, number>, b: Record<string, number>): boolean {
  return JSON.stringify(Object.entries(a).sort(([x], [y]) => x.localeCompare(y))) ===
    JSON.stringify(Object.entries(b).sort(([x], [y]) => x.localeCompare(y)));
}

export function verifyFourDbBackup(files: string[], now = Date.now()) {
  const manifestPath = findUnique(files, (path) => {
    if (!basename(path).endsWith("-manifest.json")) return false;
    try { return Array.isArray(readJson(path).entries); } catch { return false; }
  }, "manifesto do backup único dos quatro bancos");
  const manifest = readJson(manifestPath);
  if (manifest.version !== 1) throw new Error("Versão de manifesto de backup não suportada.");
  const batchId = requiredString(manifest.batchId, "manifest.batchId");
  const createdAt = assertFreshTimestamp(manifest.createdAt, "manifest.createdAt", now);
  if (!Array.isArray(manifest.entries) || manifest.entries.length !== 4) {
    throw new Error("Manifesto precisa conter exatamente quatro destinos no mesmo lote.");
  }
  const entries = manifest.entries as JsonRecord[];
  const byPhysicalDb = new Map<string, JsonRecord>();
  for (const entry of entries) {
    const db = requiredString(entry.db, "entry.db");
    if (byPhysicalDb.has(db)) throw new Error(`Entrada duplicada no manifesto: ${db}`);
    byPhysicalDb.set(db, entry);
  }

  const verified = {} as Record<(typeof REQUIRED_DATABASES)[number], {
    sha256: string;
    verifiedAt: string;
    counts: Record<string, number>;
    evidence: string;
  }>;

  for (const logicalDb of REQUIRED_DATABASES) {
    const physicalDb = BACKUP_DB_BY_TARGET[logicalDb];
    const entry = byPhysicalDb.get(physicalDb);
    if (!entry) throw new Error(`Entrada ausente para ${logicalDb} (${physicalDb}).`);
    if (entry.targetDatabase !== logicalDb) throw new Error(`Manifesto não vincula ${physicalDb} ao destino ${logicalDb}.`);
    assertTargetHostname(entry.targetHostname, logicalDb);
    if (!SHA256.test(requiredString(entry.targetUrlSha256, `${logicalDb}.targetUrlSha256`))) {
      throw new Error(`Fingerprint da URL do destino inválido para ${logicalDb}.`);
    }
    if (requiredString(entry.createdAt, `${logicalDb}.createdAt`) !== createdAt) {
      throw new Error("Os quatro dumps não pertencem ao mesmo instante/lote de backup.");
    }
    if (entry.integrityVerified !== true) throw new Error(`Backup não marcado como íntegro para ${logicalDb}.`);

    const dumpName = assertSafeArtifactName(entry.location, `${logicalDb}.location`);
    const dumpPath = findUnique(files, (path) => basename(path) === dumpName, `dump de ${logicalDb}`);
    const dumpSha = sha256File(dumpPath);
    if (!SHA256.test(requiredString(entry.checksum, `${logicalDb}.checksum`)) ||
        dumpSha.toLowerCase() !== String(entry.checksum).toLowerCase()) {
      throw new Error(`SHA-256 do dump não confere para ${logicalDb}.`);
    }

    const evidenceName = assertSafeArtifactName(entry.restoreEvidenceLocation, `${logicalDb}.restoreEvidenceLocation`);
    const evidencePath = findUnique(files, (path) => basename(path) === evidenceName, `evidência de restauração de ${logicalDb}`);
    const evidenceSha = sha256File(evidencePath);
    if (!SHA256.test(requiredString(entry.restoreEvidenceChecksum, `${logicalDb}.restoreEvidenceChecksum`)) ||
        evidenceSha.toLowerCase() !== String(entry.restoreEvidenceChecksum).toLowerCase()) {
      throw new Error(`SHA-256 da evidência não confere para ${logicalDb}.`);
    }

    const evidence = readJson(evidencePath);
    const verifiedAt = assertFreshTimestamp(evidence.restoreVerifiedAt, `${logicalDb}.restoreVerifiedAt`, now);
    if (
      evidence.db !== physicalDb ||
      evidence.restoreValidationId !== `${batchId}-${physicalDb}` ||
      entry.restoreValidationId !== evidence.restoreValidationId ||
      evidence.restoreVerifiedAt !== entry.restoreVerifiedAt ||
      evidence.dumpLocation !== dumpName ||
      String(evidence.dumpChecksum).toLowerCase() !== dumpSha.toLowerCase() ||
      evidence.integrityVerified !== true ||
      evidence.rowCountsMatch !== true ||
      evidence.sqliteIntegrityCheck !== "ok" ||
      evidence.migrationsPresent !== true
    ) {
      throw new Error(`Evidência de restauração inconsistente para ${logicalDb}.`);
    }
    const sourceCounts = requiredCounts(evidence.sourceRowCounts, `${logicalDb}.sourceRowCounts`);
    const restoredCounts = requiredCounts(evidence.restoredRowCounts, `${logicalDb}.restoredRowCounts`);
    const manifestCounts = requiredCounts(entry.rowCounts, `${logicalDb}.rowCounts`);
    if (!countsEqual(sourceCounts, restoredCounts) || !countsEqual(manifestCounts, restoredCounts)) {
      throw new Error(`Contagens do dump, manifesto e restauração divergem para ${logicalDb}.`);
    }
    if (logicalDb === "hikari-catalog-principal") {
      const fts = evidence.fts5Integrity as JsonRecord | undefined;
      if (!fts || fts.ok !== true || fts.tablePresent !== true || fts.checked !== true) {
        throw new Error("FTS5 do Catalog Principal não foi validado como íntegro.");
      }
    }
    verified[logicalDb] = { sha256: dumpSha, verifiedAt, counts: restoredCounts, evidence: evidenceName };
  }

  if (byPhysicalDb.size !== 4) throw new Error("Manifesto contém bancos inesperados além dos quatro destinos.");
  const verifiedAt = Object.values(verified).map((entry) => entry.verifiedAt).sort().at(-1)!;
  return { batchId, createdAt, verifiedAt, verified };
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const backupDir = resolve(requiredString(args["four-db-backup"], "--four-db-backup"));
  const outputCounts = resolve(requiredString(args["output-counts"], "--output-counts"));
  const outputManifest = resolve(requiredString(args["output-manifest"], "--output-manifest"));
  const backupFiles = listFiles(backupDir);
  const result = verifyFourDbBackup(backupFiles);

  const existingCounts: Record<string, number> = {};
  for (const db of REQUIRED_DATABASES) {
    for (const [table, count] of Object.entries(result.verified[db].counts)) existingCounts[`${db}.${table}`] = count;
  }
  const backupManifest = {
    version: 2,
    batchId: result.batchId,
    createdAt: result.createdAt,
    verifiedAt: result.verifiedAt,
    generatedAt: new Date().toISOString(),
    dbs: Object.fromEntries(REQUIRED_DATABASES.map((db) => [
      db,
      {
        sha256: result.verified[db].sha256,
        verified: true,
        evidence: result.verified[db].evidence,
      },
    ])),
    scope: "Quatro destinos lógicos verificados por um único manifesto de backup recente, com hostname e fingerprint de URL vinculados a cada entrada.",
  };

  mkdirSync(dirname(outputCounts), { recursive: true });
  mkdirSync(dirname(outputManifest), { recursive: true });
  writeFileSync(outputCounts, `${JSON.stringify(existingCounts, null, 2)}\n`, "utf8");
  writeFileSync(outputManifest, `${JSON.stringify(backupManifest, null, 2)}\n`, "utf8");
  process.stdout.write(`${JSON.stringify({
    ok: true,
    databasesVerified: REQUIRED_DATABASES.length,
    backupBatchId: result.batchId,
    backupCreatedAt: result.createdAt,
    backupVerifiedAt: result.verifiedAt,
    existingCountKeys: Object.keys(existingCounts).length,
    outputCounts,
    outputManifest,
    backupManifest,
  }, null, 2)}\n`);
}
if (process.argv[1] && /build-kitsu-offline-backup-counts(?:\\.ts|\\.js)$/.test(basename(process.argv[1]))) main();
if (process.argv[1] && (basename(process.argv[1]) === "build-kitsu-offline-backup-counts.ts" || basename(process.argv[1]) === "build-kitsu-offline-backup-counts.js")) main();
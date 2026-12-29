import { createHash } from "node:crypto";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, resolve, sep } from "node:path";
import { createClient } from "@libsql/client/node";
import {
  TURSO_EXPECTED_SEARCH_TRIGGERS,
  TURSO_EXPECTED_TRIGGER_SQL_DEFINITIONS,
  normalizeSqliteObjectSql,
} from "../turso-catalog-config";
import {
  FOUR_DB_TARGET_NAMES,
  loadAndValidateCheckpoint,
  type FourDbLogicalName,
  type OfflineStagingManifest,
} from "./offline-four-db";

export interface OfflineStagingRecoveryReport {
  ok: true;
  artifactRoot: string;
  manifestPath: string;
  sourceFingerprintSha256: string;
  checkpointRunId: string;
  checkpointSha256: string;
  databases: Record<FourDbLogicalName, {
    file: string;
    sizeBytes: number;
    sha256: string;
    integrityCheck: "ok";
  }>;
  fts5: {
    integrityCheck: "ok";
    indexedRows: number;
    expectedRows: number;
    triggersExactMatch: true;
  };
}

/** Validate a previously uploaded GitHub Actions artifact after downloading it into a fresh workflow. */
export async function verifyOfflineStagingArtifact(
  artifactRootPath: string,
  manifestRelativePath = "artifacts/kitsu-offline-four-db-plan/staging-manifest.json",
): Promise<OfflineStagingRecoveryReport> {
  const artifactRoot = resolve(artifactRootPath);
  const isInsideArtifact = (candidate: string) =>
    candidate === artifactRoot || candidate.startsWith(`${artifactRoot}${sep}`);
  const resolveArtifactPath = (base: string, child: string, label: string) => {
    if (!child || isAbsolute(child)) throw new Error(`Caminho inválido no manifesto: ${label}.`);
    const candidate = resolve(base, child);
    if (!isInsideArtifact(candidate)) throw new Error(`Caminho fora do artifact: ${label}.`);
    return candidate;
  };

  const manifestPath = resolveArtifactPath(artifactRoot, manifestRelativePath, "manifest");
  if (!existsSync(manifestPath) || !statSync(manifestPath).isFile()) {
    throw new Error(`Manifesto de staging não encontrado: ${manifestPath}`);
  }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as OfflineStagingManifest;
  if (manifest.version !== 1 || !/^[a-f0-9]{64}$/i.test(manifest.sourceFingerprintSha256)) {
    throw new Error("Manifesto de staging inválido ou versão não suportada.");
  }
  if (!manifest.checkpoint || !/^[a-f0-9]{64}$/i.test(manifest.checkpoint.sha256) ||
      !manifest.checkpoint.file || manifest.checkpoint.file.includes("/") || manifest.checkpoint.file.includes("\\\\")) {
    throw new Error("Referência do checkpoint inválida no manifesto.");
  }

  const manifestDirectory = dirname(manifestPath);
  const checkpointPath = resolveArtifactPath(manifestDirectory, manifest.checkpoint.file, "checkpoint");
  if (!existsSync(checkpointPath) || !statSync(checkpointPath).isFile()) {
    throw new Error("Checkpoint persistido não encontrado no artifact recuperado.");
  }
  const checkpointHash = await sha256File(checkpointPath);
  const checkpoint = loadAndValidateCheckpoint(checkpointPath, manifest.sourceFingerprintSha256);
  if (!checkpoint || checkpoint.runId !== manifest.checkpoint.runId) {
    throw new Error("Checkpoint não corresponde ao fingerprint/runId do manifesto.");
  }
  if (checkpointHash !== manifest.checkpoint.sha256 && !hasValidResumableProgress(checkpoint)) {
    throw new Error("SHA256 do checkpoint não corresponde ao manifesto e não há progresso de retomada válido.");
  }

  const stagingDirectory = resolveArtifactPath(manifestDirectory, manifest.stagingDirectory, "stagingDirectory");
  const expectedNames = [...FOUR_DB_TARGET_NAMES].sort();
  const actualNames = Object.keys(manifest.databases ?? {}).sort();
  if (JSON.stringify(actualNames) !== JSON.stringify(expectedNames)) {
    throw new Error("Manifesto não contém exatamente os quatro bancos de staging esperados.");
  }

  const databaseReports = {} as OfflineStagingRecoveryReport["databases"];
  const clients = new Map<FourDbLogicalName, ReturnType<typeof createClient>>();
  try {
    for (const db of FOUR_DB_TARGET_NAMES) {
      const entry = manifest.databases[db];
      if (!entry || entry.integrityCheck !== "ok" || !Number.isSafeInteger(entry.sizeBytes) ||
          entry.sizeBytes < 1 || !/^[a-f0-9]{64}$/i.test(entry.sha256)) {
        throw new Error(`Entrada inválida no manifesto para ${db}.`);
      }
      const filePath = resolveArtifactPath(stagingDirectory, entry.file, `database.${db}`);
      if (!existsSync(filePath) || !statSync(filePath).isFile()) {
        throw new Error(`SQLite de staging ausente para ${db}.`);
      }
      const sizeBytes = statSync(filePath).size;
      if (sizeBytes !== entry.sizeBytes) throw new Error(`Tamanho do SQLite diverge do manifesto para ${db}.`);
      const sha256 = await sha256File(filePath);
      if (sha256 !== entry.sha256) throw new Error(`SHA256 do SQLite diverge do manifesto para ${db}.`);

      const client = createClient({ url: `file:${filePath}` });
      clients.set(db, client);
      const integrity = await client.execute("PRAGMA integrity_check");
      if (String(integrity.rows[0]?.integrity_check ?? "") !== "ok") {
        throw new Error(`PRAGMA integrity_check falhou em ${db}.`);
      }
      databaseReports[db] = { file: entry.file, sizeBytes, sha256, integrityCheck: "ok" };
    }

    const catalog = clients.get("hikari-catalog-principal")!;
    const triggerRows = await catalog.execute({
      sql: "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name IN (?, ?, ?, ?, ?, ?)",
      args: [...TURSO_EXPECTED_SEARCH_TRIGGERS],
    });
    const actualTriggers = new Map(triggerRows.rows.map((row) => [String(row.name), String(row.sql ?? "")]));
    const triggersExactMatch =
      actualTriggers.size === TURSO_EXPECTED_SEARCH_TRIGGERS.length &&
      TURSO_EXPECTED_SEARCH_TRIGGERS.every((name) => {
        const actual = actualTriggers.get(name);
        return Boolean(actual) &&
          normalizeSqliteObjectSql(actual!) === normalizeSqliteObjectSql(TURSO_EXPECTED_TRIGGER_SQL_DEFINITIONS[name]);
      });
    if (!triggersExactMatch) throw new Error("Os seis triggers FTS5 não correspondem exatamente ao schema esperado.");

    const animeCountResult = await catalog.execute('SELECT COUNT(*) AS count FROM "catalog_anime"');
    const ftsCountResult = await catalog.execute('SELECT COUNT(*) AS count FROM "catalog_anime_fts"');
    const expectedRows = manifest.counts.catalog.animes;
    const animeRows = Number(animeCountResult.rows[0]?.count ?? -1);
    const indexedRows = Number(ftsCountResult.rows[0]?.count ?? -1);
    if (animeRows !== expectedRows || indexedRows !== expectedRows) {
      throw new Error(`Contagem FTS5 divergente: animes=${animeRows}, índice=${indexedRows}, esperado=${expectedRows}.`);
    }
    await catalog.execute("INSERT INTO catalog_anime_fts(catalog_anime_fts) VALUES('integrity-check')");

    return {
      ok: true,
      artifactRoot,
      manifestPath,
      sourceFingerprintSha256: manifest.sourceFingerprintSha256,
      checkpointRunId: checkpoint.runId,
      checkpointSha256: checkpointHash,
      databases: databaseReports,
      fts5: {
        integrityCheck: "ok",
        indexedRows,
        expectedRows,
        triggersExactMatch: true,
      },
    };
  } finally {
    await Promise.all([...clients.values()].map((client) => client.close()));
  }
}


/**
 * The manifest pins the initial checkpoint. A real import mutates that checkpoint
 * after each reset/batch so it can resume after interruption. Accept a changed
 * hash only when the checkpoint contains internally consistent, persisted progress.
 */
function hasValidResumableProgress(checkpoint: ReturnType<typeof loadAndValidateCheckpoint>): boolean {
  if (!checkpoint) return false;
  const validCount = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0;
  const resetDbs = checkpoint.resetCompletedDbs ?? [];
  if (!Array.isArray(resetDbs) ||
      resetDbs.some((db) => !FOUR_DB_TARGET_NAMES.includes(db)) ||
      new Set(resetDbs).size !== resetDbs.length ||
      (checkpoint.resetPhaseCompleted !== undefined && typeof checkpoint.resetPhaseCompleted !== "boolean") ||
      !validCount(checkpoint.totalBatchesExecuted) ||
      !validCount(checkpoint.totalRowsWritten) ||
      !Array.isArray(checkpoint.completedTables) ||
      !Array.isArray(checkpoint.failedBatches) ||
      !["initialized", "running", "paused_error", "paused_ambiguous", "circuit_open", "completed"].includes(checkpoint.state)) {
    return false;
  }

  const resetComplete = checkpoint.resetPhaseCompleted === true;
  if (resetComplete && resetDbs.length !== FOUR_DB_TARGET_NAMES.length) return false;
  if (!resetComplete && (
    checkpoint.totalBatchesExecuted !== 0 ||
    checkpoint.totalRowsWritten !== 0 ||
    checkpoint.completedTables.length > 0 ||
    checkpoint.pendingBatch != null
  )) return false;
  if (checkpoint.pendingBatch != null && !resetComplete) return false;

  const completedHashes = checkpoint.completedTablePlanSha256;
  if (!completedHashes || typeof completedHashes !== "object" ||
      checkpoint.completedTables.some((key) =>
        typeof key !== "string" ||
        !/^(hikari-catalog-principal|hikari-entities|hikari-episodes|hikari-public-read):[A-Za-z_][A-Za-z0-9_]*$/.test(key) ||
        !/^[a-f0-9]{64}$/i.test(String(completedHashes[key] ?? ""))
      )) return false;

  const hasProgress = resetDbs.length > 0 || resetComplete ||
    checkpoint.totalBatchesExecuted > 0 || checkpoint.totalRowsWritten > 0 ||
    checkpoint.completedTables.length > 0 || checkpoint.pendingBatch != null;
  return hasProgress;
}

async function sha256File(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest("hex");
}

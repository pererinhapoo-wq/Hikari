import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { verifyFourDbBackup } from "./build-kitsu-offline-backup-counts";

const DATABASES = [
  { physical: "hikari-catalog", logical: "hikari-catalog-principal" },
  { physical: "hikari-entities", logical: "hikari-entities" },
  { physical: "hikari-episodes", logical: "hikari-episodes" },
  { physical: "hikari-public-read", logical: "hikari-public-read" },
] as const;

function sha(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function fixture(options: { ageMs?: number; wrongTarget?: string; mixedBatch?: boolean; regionalHostnames?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "hikari-four-db-backup-"));
  const now = Date.now();
  const createdAt = new Date(now - (options.ageMs ?? 60_000)).toISOString();
  const batchId = "backup-batch-test";
  const entries = DATABASES.map(({ physical, logical }, index) => {
    const dumpName = `${batchId}-${physical}.sql`;
    const evidenceName = `${batchId}-${physical}.restore.json`;
    const dump = `-- test dump ${physical}\n`;
    writeFileSync(join(root, dumpName), dump);
    const dumpSha = sha(dump);
    const verifiedAt = new Date(now - 30_000 + index * 1000).toISOString();
    const counts = { sample: 1 };
    const evidence = {
      version: 1,
      db: physical,
      restoreValidationId: `${batchId}-${physical}`,
      restoreVerifiedAt: verifiedAt,
      dumpLocation: dumpName,
      dumpChecksum: dumpSha,
      integrityVerified: true,
      rowCountsMatch: true,
      sqliteIntegrityCheck: "ok",
      migrationsPresent: true,
      sourceRowCounts: counts,
      restoredRowCounts: counts,
      ...(logical === "hikari-catalog-principal"
        ? { fts5Integrity: { checked: true, ok: true, tablePresent: true } }
        : {}),
    };
    writeFileSync(join(root, evidenceName), JSON.stringify(evidence));
    const evidenceSha = sha(JSON.stringify(evidence));
    return {
      db: physical,
      targetDatabase: options.wrongTarget === logical ? "wrong-database" : logical,
      targetHostname: options.regionalHostnames
        ? `${logical}-${physical}.aws-sa-east-1.turso.io`
        : `${logical}-org.turso.io`,
      targetUrlSha256: "a".repeat(64),
      createdAt: options.mixedBatch && index === 3 ? new Date(now - 120_000).toISOString() : createdAt,
      location: dumpName,
      checksum: dumpSha,
      integrityVerified: true,
      restoreEvidenceLocation: evidenceName,
      restoreEvidenceChecksum: evidenceSha,
      restoreVerifiedAt: verifiedAt,
      restoreValidationId: `${batchId}-${physical}`,
      rowCounts: counts,
    };
  });
  writeFileSync(join(root, `${batchId}-manifest.json`), JSON.stringify({
    version: 1,
    batchId,
    createdAt,
    entries,
  }));
  return { root, now };
}

test("accepts four fresh backups from one batch with explicit destination binding", () => {
  const data = fixture();
  try {
    const result = verifyFourDbBackup(readdirSync(data.root).map((name) => join(data.root, name)), data.now);
    assert.equal(result.batchId, "backup-batch-test");
    assert.equal(Object.keys(result.verified).length, 4);
  } finally {
    rmSync(data.root, { recursive: true, force: true });
  }
});


test("accepts regional Turso hostnames for all four logical destinations", () => {
  const data = fixture({ regionalHostnames: true });
  try {
    const result = verifyFourDbBackup(readdirSync(data.root).map((name) => join(data.root, name)), data.now);
    assert.equal(Object.keys(result.verified).length, 4);
  } finally {
    rmSync(data.root, { recursive: true, force: true });
  }
});

test("rejects backups older than 24 hours", () => {
  const data = fixture({ ageMs: 25 * 60 * 60 * 1000 });
  try {
    assert.throws(
      () => verifyFourDbBackup(readdirSync(data.root).map((name) => join(data.root, name)), data.now),
      /mais de 24 horas/,
    );
  } finally {
    rmSync(data.root, { recursive: true, force: true });
  }
});

test("rejects a backup entry bound to the wrong logical database", () => {
  const data = fixture({ wrongTarget: "hikari-entities" });
  try {
    assert.throws(
      () => verifyFourDbBackup(readdirSync(data.root).map((name) => join(data.root, name)), data.now),
      /não vincula hikari-entities ao destino hikari-entities/,
    );
  } finally {
    rmSync(data.root, { recursive: true, force: true });
  }
});

test("rejects entries captured outside the same backup batch timestamp", () => {
  const data = fixture({ mixedBatch: true });
  try {
    assert.throws(
      () => verifyFourDbBackup(readdirSync(data.root).map((name) => join(data.root, name)), data.now),
      /não pertencem ao mesmo instante\/lote/,
    );
  } finally {
    rmSync(data.root, { recursive: true, force: true });
  }
});

import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createClient } from "@libsql/client/web";
import { readTursoCatalogPrimaryConfig } from "../src/lib/turso-catalog";
import {
  exportDatabaseLogicalDump,
  restoreAndVerifyDumpInIsolation,
  sha256File,
} from "../src/lib/kitsu-import/backup-restore.server";

function toHttpUrl(url: string): string {
  return url.startsWith("libsql://") ? `https://${url.slice("libsql://".length)}` : url;
}

async function main(): Promise<void> {
  const config = readTursoCatalogPrimaryConfig();
  if (!config.configured || !config.url || !config.authToken) {
    throw new Error(`Credenciais do Catalog Principal ausentes: ${config.reason}`);
  }

  const parsed = new URL(toHttpUrl(config.url));
  const targetHostname = parsed.hostname.toLowerCase();
  if (!targetHostname.endsWith(".turso.io") ||
      (targetHostname !== "hikari-catalog-principal" && !targetHostname.startsWith("hikari-catalog-principal-"))) {
    throw new Error("Hostname não identifica hikari-catalog-principal. Backup cancelado antes de abrir conexão Turso.");
  }

  const outputDir = resolve("./backups/catalog-principal");
  mkdirSync(outputDir, { recursive: true });
  const batchId = `hikari-catalog-principal-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  const dumpName = `${batchId}.sql`;
  const evidenceName = `${batchId}.restore.json`;
  const manifestName = `${batchId}-manifest.json`;
  const reportName = `${batchId}-report.json`;
  const client = createClient({ url: toHttpUrl(config.url), authToken: config.authToken });

  try {
    console.log(`[catalog-primary-backup] Destino validado: ${parsed.hostname}`);
    console.log("[catalog-primary-backup] Exportando somente hikari-catalog...");
    const dump = await exportDatabaseLogicalDump("hikari-catalog", client);
    const dumpPath = join(outputDir, dumpName);
    writeFileSync(dumpPath, dump.sql, "utf8");
    const dumpSha = await sha256File(dumpPath);
    if (dumpSha !== dump.sha256) throw new Error("SHA-256 do dump divergiu após gravação.");

    console.log("[catalog-primary-backup] Restaurando dump em SQLite isolado...");
    const evidence = await restoreAndVerifyDumpInIsolation({
      dbName: "hikari-catalog",
      dumpSql: dump.sql,
      dumpLocation: dumpName,
      dumpChecksum: dumpSha,
      sourceRowCounts: dump.sourceRowCounts,
      sourceTables: dump.tables,
      targetHostname,
      restoreValidationId: batchId,
    });
    const evidencePath = join(outputDir, evidenceName);
    writeFileSync(evidencePath, JSON.stringify(evidence, null, 2), "utf8");
    const evidenceSha = await sha256File(evidencePath);

    const manifest = {
      version: 1,
      database: "hikari-catalog-principal",
      targetHostname,
      createdAt: new Date().toISOString(),
      dump: { file: dumpName, sha256: dumpSha, sizeBytes: dump.sizeBytes },
      restoreEvidence: { file: evidenceName, sha256: evidenceSha, integrityVerified: evidence.integrityVerified },
      rowCounts: evidence.restoredRowCounts,
      tables: dump.tables,
      indexes: dump.indexes,
      triggers: dump.triggers,
      fts5Tables: dump.fts5Tables,
      scope: "Somente hikari-catalog-principal; nenhum outro banco foi conectado.",
    };
    const manifestPath = join(outputDir, manifestName);
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf8");
    const reportPath = join(outputDir, reportName);
    writeFileSync(reportPath, JSON.stringify({
      ok: evidence.integrityVerified && dumpSha === manifest.dump.sha256,
      database: "hikari-catalog-principal",
      dumpSha256: dumpSha,
      evidenceSha256: evidenceSha,
      integrityVerified: evidence.integrityVerified,
      errors: evidence.errors,
    }, null, 2), "utf8");

    console.log(JSON.stringify({
      ok: evidence.integrityVerified,
      database: "hikari-catalog-principal",
      dumpPath,
      manifestPath,
      reportPath,
      dumpSha256: dumpSha,
      evidenceSha256: evidenceSha,
      integrityVerified: evidence.integrityVerified,
      rowCounts: evidence.restoredRowCounts,
      errors: evidence.errors,
    }, null, 2));
    if (!evidence.integrityVerified) process.exitCode = 1;
  } finally {
    client.close();
  }
}

main().catch((error) => {
  console.error("[catalog-primary-backup] Falha:", error instanceof Error ? error.message : "erro desconhecido");
  process.exitCode = 1;
});

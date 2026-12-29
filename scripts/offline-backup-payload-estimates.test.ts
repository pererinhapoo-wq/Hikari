import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const root = process.cwd();
const cli = (script: string, argv: string[]) =>
  execFileSync(process.execPath, ["--import", "tsx", join(root, "scripts", script), ...argv], {
    cwd: root,
    encoding: "utf8",
  });
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const writeJson = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value, null, 2));
const writeJsonl = (path: string, values: unknown[]) =>
  writeFileSync(path, values.map((value) => JSON.stringify(value)).join("\n") + "\n");

test("backup counts builder validates four independent restore evidences and emits qualified counts", () => {
  const dir = mkdtempSync(join(tmpdir(), "hikari-backup-counts-test-"));
  const catalog = join(dir, "catalog");
  const other = join(dir, "other");
  const out = join(dir, "out");
  mkdirSync(catalog);
  mkdirSync(other);
  mkdirSync(out);

  const catalogDumpName = "catalog.sql";
  const catalogEvidenceName = "catalog.restore.json";
  const catalogDump = "CREATE TABLE catalog_anime(id TEXT);";
  writeFileSync(join(catalog, catalogDumpName), catalogDump);
  const catalogCounts = {
    _turso_migrations: 5, catalog_anime: 0, anime_alias: 0,
    catalog_anime_id_alias: 0, catalog_anime_fts: 0, turso_sync_state: 0,
  };
  const catalogHostname = "hikari-catalog-principal-test.turso.io";
  const catalogEvidence = {
    db: "hikari-catalog", targetHostname: catalogHostname,
    restoreVerifiedAt: "2026-12-28T23:56:49.080Z",
    dumpLocation: catalogDumpName, dumpChecksum: sha(catalogDump),
    integrityVerified: true, rowCountsMatch: true, sqliteIntegrityCheck: "ok",
    migrationsPresent: true, fts5Integrity: { ok: true, tablePresent: true },
    sourceRowCounts: catalogCounts,
  };
  writeJson(join(catalog, catalogEvidenceName), catalogEvidence);
  const evidenceSha = sha(readFileSync(join(catalog, catalogEvidenceName), "utf8"));
  writeJson(join(catalog, "catalog-manifest.json"), {
    database: "hikari-catalog-principal", targetHostname: catalogHostname,
    dump: { file: catalogDumpName, sha256: sha(catalogDump) },
    restoreEvidence: { file: catalogEvidenceName, sha256: evidenceSha, integrityVerified: true },
    rowCounts: catalogCounts,
  });

  const genericBackupEntries: Array<Record<string, unknown>> = [{
    db: "hikari-catalog", targetHostname: catalogHostname,
    checksum: sha(catalogDump),
    restoreEvidenceLocation: catalogEvidenceName,
    restoreEvidenceChecksum: evidenceSha,
  }];
  for (const [db, table] of [
    ["hikari-entities", "catalog_character"],
    ["hikari-episodes", "catalog_episode"],
    ["hikari-public-read", "public_anime_projection"],
  ]) {
    const dumpName = `${db}.sql`;
    const evidenceName = `${db}.restore.json`;
    const dump = `-- ${db} logical dump`;
    const targetHostname = `${db}-test.turso.io`;
    writeFileSync(join(other, dumpName), dump);
    writeJson(join(other, evidenceName), {
      db, targetHostname, restoreVerifiedAt: "2026-12-28T23:43:55.000Z",
      dumpLocation: dumpName, dumpChecksum: sha(dump),
      integrityVerified: true, rowCountsMatch: true, sqliteIntegrityCheck: "ok",
      migrationsPresent: true,
      sourceRowCounts: { _turso_migrations: 1, [table]: 0 },
    });
    genericBackupEntries.push({
      db, targetHostname, checksum: sha(dump),
      restoreEvidenceLocation: evidenceName,
      restoreEvidenceChecksum: sha(readFileSync(join(other, evidenceName), "utf8")),
    });
  }
  writeJson(join(other, "hikari-kitsu-four-db-backup-manifest.json"), {
    version: 1, entries: genericBackupEntries,
  });

  cli("build-kitsu-offline-backup-counts.ts", [
    `--catalog-backup=${catalog}`,
    `--other-backups=${other}`,
    `--output-counts=${join(out, "counts.json")}`,
    `--output-manifest=${join(out, "manifest.json")}`,
  ]);
  const counts = JSON.parse(readFileSync(join(out, "counts.json"), "utf8"));
  const manifest = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8"));
  assert.equal(counts["hikari-catalog-principal.catalog_anime"], 0);
  assert.equal(counts["hikari-entities.catalog_character"], 0);
  assert.equal(counts["hikari-episodes.catalog_episode"], 0);
  assert.equal(counts["hikari-public-read.public_anime_projection"], 0);
  assert.equal(Object.keys(manifest.dbs).length, 4);
  assert.ok(Object.values(manifest.dbs).every((entry: any) => entry.verified === true));
});

test("backup counts builder rejects a dump whose checksum differs from restore evidence", () => {
  const dir = mkdtempSync(join(tmpdir(), "hikari-backup-counts-invalid-"));
  const catalog = join(dir, "catalog");
  const other = join(dir, "other");
  mkdirSync(catalog);
  mkdirSync(other);
  const dumpName = "catalog.sql";
  writeFileSync(join(catalog, dumpName), "tampered");
  const evidenceName = "catalog.restore.json";
  const counts = { _turso_migrations: 5, catalog_anime: 0 };
  const evidence = {
    db: "hikari-catalog", restoreVerifiedAt: "2026-12-28T23:56:49.080Z",
    dumpLocation: dumpName, dumpChecksum: sha("original"),
    integrityVerified: true, rowCountsMatch: true, sqliteIntegrityCheck: "ok",
    migrationsPresent: true, fts5Integrity: { ok: true, tablePresent: true },
    sourceRowCounts: counts,
  };
  writeJson(join(catalog, evidenceName), evidence);
  writeJson(join(catalog, "catalog-manifest.json"), {
    database: "hikari-catalog-principal", dump: { file: dumpName, sha256: sha("tampered") },
    restoreEvidence: { file: evidenceName, sha256: sha(readFileSync(join(catalog, evidenceName), "utf8")), integrityVerified: true },
    rowCounts: counts,
  });
  assert.throws(() => cli("build-kitsu-offline-backup-counts.ts", [
    `--catalog-backup=${catalog}`, `--other-backups=${other}`,
    `--output-counts=${join(dir, "counts.json")}`, `--output-manifest=${join(dir, "manifest.json")}`,
  ]));
});

test("payload estimator maps maximum serialized source rows to all normalized tables", () => {
  const dir = mkdtempSync(join(tmpdir(), "hikari-payload-estimate-test-"));
  const catalog = join(dir, "catalog");
  const entities = join(dir, "entities");
  const episodes = join(dir, "episodes");
  mkdirSync(catalog);
  mkdirSync(entities);
  mkdirSync(episodes);
  writeJsonl(join(catalog, "catalog-anime.jsonl"), [{
    anime: { id: "a", title: "A" },
    aliases: [{ anime_id: "a", alias: "Alias", alias_norm: "alias" }],
    idAliases: [{ old_id: "old", current_id: "a" }],
  }]);
  const entityNames = [
    "characters", "people", "studios", "companies", "anime-characters",
    "character-voice-actors", "anime-staff", "anime-studios", "anime-companies",
  ];
  for (const name of entityNames) writeJsonl(join(entities, `${name}.jsonl`), [{ id: name, label: "x".repeat(20) }]);
  writeJsonl(join(episodes, "seasons.jsonl"), [{ animeId: "a", number: 1 }]);
  writeJsonl(join(episodes, "episodes.jsonl"), [{ id: "ep", animeId: "a", synopsis: "x".repeat(40) }]);

  const output = join(dir, "payload.json");
  cli("estimate-kitsu-offline-payloads.ts", [
    `--catalog=${catalog}`, `--entities=${entities}`, `--episodes=${episodes}`, `--output=${output}`,
  ]);
  const result = JSON.parse(readFileSync(output, "utf8"));
  assert.equal(Object.keys(result.maxSerializedRowBytesByTable).length, 18);
  assert.equal(result.maxSerializedRowBytesByTable.catalog_anime, Buffer.byteLength(JSON.stringify({ id: "a", title: "A" })));
  assert.ok(result.maxSerializedRowBytesByTable.public_episode_projection > result.maxSerializedRowBytesByTable.catalog_episode);
});


test("payload estimator handles entity files larger than the JavaScript argument limit", () => {
  const dir = mkdtempSync(join(tmpdir(), "hikari-payload-estimate-large-test-"));
  const catalog = join(dir, "catalog");
  const entities = join(dir, "entities");
  const episodes = join(dir, "episodes");
  mkdirSync(catalog);
  mkdirSync(entities);
  mkdirSync(episodes);
  writeJsonl(join(catalog, "catalog-anime.jsonl"), [{
    anime: { id: "a", title: "A" },
    aliases: [],
    idAliases: [],
  }]);
  const entityNames = [
    "characters", "people", "studios", "companies", "anime-characters",
    "character-voice-actors", "anime-staff", "anime-studios", "anime-companies",
  ];
  for (const name of entityNames) {
    const path = join(entities, `${name}.jsonl`);
    if (name === "characters") {
      const rows = Array.from({ length: 150_000 }, (_, id) => JSON.stringify({ id, label: "x" }));
      writeFileSync(path, rows.join("\n") + "\n");
    } else {
      writeJsonl(path, [{ id: name, label: "x" }]);
    }
  }
  writeJsonl(join(episodes, "seasons.jsonl"), [{ animeId: "a", number: 1 }]);
  writeJsonl(join(episodes, "episodes.jsonl"), [{ id: "ep", animeId: "a" }]);

  const output = join(dir, "payload.json");
  cli("estimate-kitsu-offline-payloads.ts", [
    `--catalog=${catalog}`, `--entities=${entities}`, `--episodes=${episodes}`, `--output=${output}`,
  ]);
  const result = JSON.parse(readFileSync(output, "utf8"));
  assert.equal(result.maxSerializedRowBytesByTable.catalog_character, Buffer.byteLength(JSON.stringify({ id: 149_999, label: "x" })));
});

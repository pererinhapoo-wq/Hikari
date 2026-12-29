import assert from "node:assert/strict";
import test from "node:test";
import { createCheckpoint, type OfflinePreparationReport } from "../src/lib/kitsu-import/offline-four-db";
import { diffSqliteSchemaObjects, executeOfflineFourDbRemoteImport } from "../src/lib/kitsu-import/offline-four-db-remote-import";

const targets = {
  "hikari-catalog-principal": { url: "", authToken: "" },
  "hikari-entities": { url: "", authToken: "" },
  "hikari-episodes": { url: "", authToken: "" },
  "hikari-public-read": { url: "", authToken: "" },
};

test("remote executor rejects an invalid preparation before validating or opening remote targets", async () => {
  const checkpoint = createCheckpoint("a".repeat(64));
  const preparation = {
    ok: false,
    sourceFingerprintSha256: "a".repeat(64),
    staging: { keptOnDisk: false },
  } as unknown as OfflinePreparationReport;

  await assert.rejects(
    () => executeOfflineFourDbRemoteImport({
      preparation,
      targets,
      checkpoint,
      checkpointPath: "/tmp/unused-checkpoint.json",
    }),
    /Preparação offline inválida ou staging não persistido/,
  );
});

test("remote executor rejects a mismatched checkpoint fingerprint before opening targets", async () => {
  const checkpoint = createCheckpoint("b".repeat(64));
  const preparation = {
    ok: true,
    sourceFingerprintSha256: "a".repeat(64),
    staging: { keptOnDisk: true },
  } as unknown as OfflinePreparationReport;

  await assert.rejects(
    () => executeOfflineFourDbRemoteImport({
      preparation,
      targets,
      checkpoint,
      checkpointPath: "/tmp/unused-checkpoint.json",
    }),
    /fingerprints diferentes/,
  );
});


test("remote schema comparison rejects column, constraint, index and extra-object drift", () => {
  const expected = [
    { type: "table", name: "catalog_anime", sql: 'CREATE TABLE "catalog_anime" ("id" TEXT PRIMARY KEY, "title" TEXT NOT NULL)' },
    { type: "index", name: "catalog_anime_title_idx", sql: 'CREATE INDEX "catalog_anime_title_idx" ON "catalog_anime" ("title")' },
  ];
  assert.deepEqual(diffSqliteSchemaObjects(expected, expected), []);

  const changedColumn = [
    { ...expected[0]!, sql: 'CREATE TABLE "catalog_anime" ("id" TEXT PRIMARY KEY, "title" TEXT)' },
    expected[1]!,
  ];
  assert.ok(diffSqliteSchemaObjects(expected, changedColumn).some((item) => item.includes("DDL divergente: table:catalog_anime")));

  const missingIndex = [expected[0]!];
  assert.ok(diffSqliteSchemaObjects(expected, missingIndex).some((item) => item.includes("ausente: index:catalog_anime_title_idx")));

  const unexpectedIndex = [
    ...expected,
    { type: "index", name: "unexpected_idx", sql: 'CREATE INDEX "unexpected_idx" ON "catalog_anime" ("id")' },
  ];
  assert.ok(diffSqliteSchemaObjects(expected, unexpectedIndex).some((item) => item.includes("inesperado: index:unexpected_idx")));
});

import assert from "node:assert/strict";
import test from "node:test";
import { createCheckpoint, type OfflinePreparationReport } from "../src/lib/kitsu-import/offline-four-db";
import { executeOfflineFourDbRemoteImport } from "../src/lib/kitsu-import/offline-four-db-remote-import";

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

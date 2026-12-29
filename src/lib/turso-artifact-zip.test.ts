import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { BlobWriter, TextReader, Uint8ArrayReader, ZipWriter } from "@zip.js/zip.js";
import {
  FOUR_DB_TARGET_NAMES,
  isAcceptedFileNameForDb,
  type FourDbLogicalName,
  type LocalDbSnapshot,
} from "./turso-four-db-upload";
import {
  extractAndVerifyArtifactZip,
  normalizeZipEntryPath,
  verifySnapshotCountsAgainstManifest,
} from "./turso-artifact-zip-client";

function sha256Hex(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function makeFakeSqliteBytes(tag: string): Uint8Array {
  const header = new TextEncoder().encode("SQLite format 3\0");
  const body = new TextEncoder().encode(`fake-db:${tag}:payload-for-zip-test`);
  const out = new Uint8Array(header.length + body.length);
  out.set(header, 0);
  out.set(body, header.length);
  return out;
}

const DB_FILES: Record<FourDbLogicalName, string> = {
  "hikari-catalog-principal": "staging-catalog.sqlite",
  "hikari-entities": "staging-entities.sqlite",
  "hikari-episodes": "staging-episodes.sqlite",
  "hikari-public-read": "staging-public-read.sqlite",
};

async function buildArtifactZip(options?: {
  tamperCatalogBytes?: boolean;
  omitPublicRead?: boolean;
  badManifestSize?: boolean;
  badCheckpointHash?: boolean;
  prepReportOk?: boolean;
  omitManifest?: boolean;
  extraUnsafePath?: string;
  duplicatePath?: boolean;
}): Promise<{ blob: Blob & { name: string }; fingerprint: string; bytesByDb: Record<FourDbLogicalName, Uint8Array> }> {
  const writer = new ZipWriter(new BlobWriter("application/zip"));

  const bytesByDb = {} as Record<FourDbLogicalName, Uint8Array>;
  const manifestDbs = {} as Record<
    FourDbLogicalName,
    { file: string; sizeBytes: number; sha256: string; integrityCheck: "ok" }
  >;

  for (const db of FOUR_DB_TARGET_NAMES) {
    const raw = makeFakeSqliteBytes(db);
    bytesByDb[db] = raw;
    manifestDbs[db] = {
      file: DB_FILES[db],
      sizeBytes: options?.badManifestSize && db === "hikari-entities" ? raw.byteLength + 10 : raw.byteLength,
      sha256: sha256Hex(raw),
      integrityCheck: "ok",
    };
  }

  const fingerprint = sha256Hex(
    FOUR_DB_TARGET_NAMES.map((db) => `${db}:${manifestDbs[db].sha256}`).join("|"),
  );

  const checkpointObj = {
    version: 1,
    runId: "52452095602",
    sourceFingerprintSha256: fingerprint,
    completedStages: ["catalog", "entities", "episodes", "public-read"],
  };
  const checkpointText = JSON.stringify(checkpointObj, null, 2);
  const checkpointHash = options?.badCheckpointHash
    ? "0".repeat(64)
    : sha256Hex(checkpointText);

  const manifest = {
    version: 1,
    generatedAt: "2026-12-29T00:00:00.000Z",
    sourceFingerprintSha256: fingerprint,
    stagingDirectory: "../../hikari-offline-staging",
    checkpoint: {
      file: "checkpoint.json",
      runId: "52452095602",
      sha256: checkpointHash,
    },
    databases: manifestDbs,
    counts: {
      catalog: { animes: 10, aliases: 25, idAliases: 2, total: 37 },
      entities: {
        characters: 5,
        people: 4,
        studios: 2,
        companies: 1,
        animeCharacters: 8,
        characterVoiceActors: 6,
        animeStaff: 3,
        animeStudios: 2,
        animeCompanies: 1,
        total: 32,
      },
      episodes: { seasons: 12, episodes: 120, rawAuditKitsuEpisodes: 0, totalNormalized: 132 },
      publicRead: {
        publicAnimeProjection: 10,
        publicAnimeAliasProjection: 2,
        publicEpisodeProjection: 120,
        total: 132,
      },
    },
    fts5: {
      integrityCheck: "ok",
      indexedRows: 10,
      expectedRows: 10,
      triggersExactMatch: true,
    },
  };

  if (!options?.omitManifest) {
    await writer.add(
      "artifacts/kitsu-offline-four-db-plan/staging-manifest.json",
      new TextReader(JSON.stringify(manifest, null, 2)),
    );
  }
  await writer.add(
    "artifacts/kitsu-offline-four-db-plan/checkpoint.json",
    new TextReader(checkpointText),
  );
  await writer.add(
    "artifacts/kitsu-offline-four-db-plan/preparation-report.json",
    new TextReader(JSON.stringify({ ok: options?.prepReportOk ?? true })),
  );
  await writer.add(
    "artifacts/kitsu-offline-four-db-plan/payload-estimates.json",
    new TextReader(JSON.stringify({ estimatedBytes: 1024 })),
  );

  for (const db of FOUR_DB_TARGET_NAMES) {
    if (options?.omitPublicRead && db === "hikari-public-read") continue;
    let payload = bytesByDb[db];
    if (options?.tamperCatalogBytes && db === "hikari-catalog-principal") {
      payload = new Uint8Array(payload);
      payload[payload.length - 1] ^= 0xff;
    }
    const zipPath =
      options?.duplicatePath && db === "hikari-catalog-principal"
        ? `alt-a/${DB_FILES[db]}`
        : `hikari-offline-staging/${DB_FILES[db]}`;
    await writer.add(zipPath, new Uint8ArrayReader(payload));
    if (options?.duplicatePath && db === "hikari-catalog-principal") {
      await writer.add(`alt-b/${DB_FILES[db]}`, new Uint8ArrayReader(payload));
    }
  }

  if (options?.extraUnsafePath) {
    await writer.add(options.extraUnsafePath, new TextReader("evil"));
  }

  const rawBlob = await writer.close();
  const named = Object.assign(rawBlob, { name: "kitsu-offline-four-db-plan-52452095602.zip" });
  return { blob: named, fingerprint, bytesByDb };
}

describe("isAcceptedFileNameForDb", () => {
  it("accepts both legacy *.db and artifact staging-*.sqlite filenames per fixed slot", () => {
    assert.equal(isAcceptedFileNameForDb("hikari-catalog-principal", "catalog.db"), true);
    assert.equal(isAcceptedFileNameForDb("hikari-catalog-principal", "staging-catalog.sqlite"), true);
    assert.equal(isAcceptedFileNameForDb("hikari-entities", "entities.db"), true);
    assert.equal(isAcceptedFileNameForDb("hikari-entities", "staging-entities.sqlite"), true);
    assert.equal(isAcceptedFileNameForDb("hikari-episodes", "episodes.db"), true);
    assert.equal(isAcceptedFileNameForDb("hikari-episodes", "staging-episodes.sqlite"), true);
    assert.equal(isAcceptedFileNameForDb("hikari-public-read", "public-read.db"), true);
    assert.equal(isAcceptedFileNameForDb("hikari-public-read", "staging-public-read.sqlite"), true);
  });

  it("rejects mismatched slots and arbitrary filenames", () => {
    assert.equal(isAcceptedFileNameForDb("hikari-catalog-principal", "staging-entities.sqlite"), false);
    assert.equal(isAcceptedFileNameForDb("hikari-entities", "catalog.db"), false);
    assert.equal(isAcceptedFileNameForDb("hikari-episodes", "random.sqlite"), false);
    assert.equal(isAcceptedFileNameForDb("hikari-public-read", ""), false);
  });
});

describe("normalizeZipEntryPath", () => {
  it("normalizes safe paths and rejects traversal, absolute, and backslash paths", () => {
    assert.equal(
      normalizeZipEntryPath("hikari-offline-staging/staging-catalog.sqlite"),
      "hikari-offline-staging/staging-catalog.sqlite",
    );
    assert.throws(() => normalizeZipEntryPath("../evil.sqlite"));
    assert.throws(() => normalizeZipEntryPath("foo/../bar.sqlite"));
    assert.throws(() => normalizeZipEntryPath("/etc/passwd"));
    assert.throws(() => normalizeZipEntryPath("C:\\evil.sqlite"));
    assert.throws(() => normalizeZipEntryPath("dir\\file.sqlite"));
    assert.throws(() => normalizeZipEntryPath("bad\0name.sqlite"));
  });
});

describe("extractAndVerifyArtifactZip", () => {
  it("extracts and verifies the complete four-db artifact ZIP and manifest", async () => {
    const { blob, fingerprint, bytesByDb } = await buildArtifactZip();
    const seen: FourDbLogicalName[] = [];

    const result = await extractAndVerifyArtifactZip(blob, {
      keepBuffers: false,
      onDatabaseExtracted: async (extracted) => {
        seen.push(extracted.db);
        assert.equal(extracted.fileName, DB_FILES[extracted.db]);
        assert.equal(extracted.fileSizeBytes, bytesByDb[extracted.db].byteLength);
        assert.equal(extracted.sha256, sha256Hex(bytesByDb[extracted.db]));
      },
    });

    assert.equal(result.ok, true);
    assert.equal(result.errors.length, 0);
    assert.equal(result.manifest.found, true);
    assert.equal(result.manifest.verified, true);
    assert.equal(result.manifest.sourceFingerprintSha256, fingerprint);
    assert.equal(result.manifest.checkpoint?.verified, true);
    assert.equal(result.manifest.checkpoint?.runId, "52452095602");
    assert.equal(result.manifest.fts5?.integrityCheck, "ok");
    assert.equal(result.manifest.preparationReportOk, true);
    assert.deepEqual(seen, [...FOUR_DB_TARGET_NAMES]);
    assert.equal(result.databases["hikari-catalog-principal"]?.buffer.byteLength, 0);

    // Count comparison against manifest
    const validCatalogSnapshot: LocalDbSnapshot = {
      db: "hikari-catalog-principal",
      fileName: "staging-catalog.sqlite",
      fileSizeBytes: bytesByDb["hikari-catalog-principal"].byteLength,
      sha256: sha256Hex(bytesByDb["hikari-catalog-principal"]),
      integrityCheck: "ok",
      foreignKeyViolations: 0,
      schemaObjects: [],
      rowCounts: { catalog_anime: 10, anime_alias: 25, catalog_anime_id_alias: 2 },
    };
    assert.deepEqual(
      verifySnapshotCountsAgainstManifest("hikari-catalog-principal", validCatalogSnapshot, result.manifest),
      [],
    );

    const mismatchedSnapshot: LocalDbSnapshot = {
      ...validCatalogSnapshot,
      rowCounts: { catalog_anime: 9, anime_alias: 25, catalog_anime_id_alias: 2 },
    };
    const mismatches = verifySnapshotCountsAgainstManifest(
      "hikari-catalog-principal",
      mismatchedSnapshot,
      result.manifest,
    );
    assert.equal(mismatches.length, 1);
    assert.match(mismatches[0]!, /catalog_anime/);
  });

  it("fails closed when a SQLite file SHA-256 diverges from staging-manifest.json", async () => {
    const { blob } = await buildArtifactZip({ tamperCatalogBytes: true });
    const result = await extractAndVerifyArtifactZip(blob);
    assert.equal(result.ok, false);
    assert.equal(result.manifest.verified, false);
    assert.ok(result.errors.some((e) => e.includes("SHA-256") && e.includes("catalog")));
  });

  it("fails closed when file size diverges from staging-manifest.json", async () => {
    const { blob } = await buildArtifactZip({ badManifestSize: true });
    const result = await extractAndVerifyArtifactZip(blob);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((e) => e.includes("tamanho") && e.includes("entities")));
  });

  it("fails closed when checkpoint hash diverges or preparation-report.json is ok=false", async () => {
    const badCp = await buildArtifactZip({ badCheckpointHash: true });
    const resCp = await extractAndVerifyArtifactZip(badCp.blob);
    assert.equal(resCp.ok, false);
    assert.equal(resCp.manifest.checkpoint?.verified, false);

    const badPrep = await buildArtifactZip({ prepReportOk: false });
    const resPrep = await extractAndVerifyArtifactZip(badPrep.blob);
    assert.equal(resPrep.ok, false);
    assert.equal(resPrep.manifest.preparationReportOk, false);
  });

  it("fails closed when one of the four SQLite databases is missing", async () => {
    const { blob } = await buildArtifactZip({ omitPublicRead: true });
    const result = await extractAndVerifyArtifactZip(blob);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((e) => e.includes("hikari-public-read")));
  });

  it("warns gracefully when staging-manifest.json is absent while still extracting all four SQLite files", async () => {
    const { blob } = await buildArtifactZip({ omitManifest: true });
    const result = await extractAndVerifyArtifactZip(blob);
    assert.equal(result.ok, true);
    assert.equal(result.manifest.found, false);
    assert.equal(result.manifest.verified, false);
    assert.ok(result.warnings.some((w) => w.includes("staging-manifest.json")));
    for (const db of FOUR_DB_TARGET_NAMES) {
      assert.ok(result.databases[db] !== null);
    }
  });

  it("rejects path traversal entries and duplicate entries inside the ZIP", async () => {
    const traversal = await buildArtifactZip({ extraUnsafePath: "../evil.sqlite" });
    await assert.rejects(
      () => extractAndVerifyArtifactZip(traversal.blob),
      /travessia|unsafe filename/i,
    );

    const dup = await buildArtifactZip({ duplicatePath: true });
    const dupRes = await extractAndVerifyArtifactZip(dup.blob);
    assert.equal(dupRes.ok, false);
    assert.ok(dupRes.errors.some((e) => /amb[ií]gu/i.test(e)));
  });
});

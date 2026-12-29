import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createClient, type Client } from "@libsql/client/node";
import {
  createCheckpoint,
  DEFAULT_BATCH_CONFIG,
  FOUR_DB_TARGET_NAMES,
  FK_SAFE_INSERT_ORDER,
  type Fts5RebuildReport,
  type FourDbLogicalName,
} from "../src/lib/kitsu-import/offline-four-db";
import {
  buildExpectedOfflineRowsByTable,
  runOfflineFourDbStagingImport,
  type ExpectedOfflineRowsByTable,
} from "../src/lib/kitsu-import/offline-four-db-remote-executor.server";
import { saveCheckpointAtomic } from "../src/lib/kitsu-import/offline-four-db";

const primaryKeys: Record<string, string[]> = {
  catalog_anime: ["id"],
  anime_alias: ["anime_id", "alias_norm"],
  catalog_anime_id_alias: ["old_id"],
  catalog_character: ["id"],
  catalog_studio: ["id"],
  catalog_company: ["id"],
  catalog_person: ["id"],
  anime_character: ["animeId", "characterId"],
  character_voice_actor: ["animeId", "characterId", "personId", "language"],
  anime_studio: ["animeId", "studioId"],
  anime_company: ["animeId", "companyId", "role"],
  anime_staff: ["animeId", "personId", "role"],
  catalog_season: ["animeId", "number"],
  catalog_episode: ["id"],
  public_anime_projection: ["anime_id"],
  public_anime_alias_projection: ["old_id"],
  public_episode_projection: ["episode_id"],
};

const fakeFtsReport: Fts5RebuildReport = {
  triggersBefore: [],
  triggersAfter: [],
  triggersExactMatch: true,
  integrityCheck: "ok",
  indexedRows: 1,
  expectedRows: 1,
};

function createTables(client: Client, db: FourDbLogicalName): Promise<void> {
  return (async () => {
    for (const table of FK_SAFE_INSERT_ORDER[db]) {
      const keys = primaryKeys[table]!;
      const columns = [...keys.map((key) => `"${key}" TEXT NOT NULL`), '"payload" TEXT'];
      const primaryKey = `PRIMARY KEY (${keys.map((key) => `"${key}"`).join(", ")})`;
      await client.execute(`CREATE TABLE "${table}" (${[...columns, primaryKey].join(", ")})`);
    }
  })();
}

function expectedRows(): ExpectedOfflineRowsByTable {
  const counts: ExpectedOfflineRowsByTable = {};
  for (const db of FOUR_DB_TARGET_NAMES) {
    for (const table of FK_SAFE_INSERT_ORDER[db]) counts[`${db}.${table}`] = 0;
  }
  counts["hikari-catalog-principal.catalog_anime"] = 1;
  return counts;
}

async function createFourDbFiles(root: string, prefix: string, includeAnime: boolean) {
  const paths = {} as Record<FourDbLogicalName, string>;
  const clients = {} as Record<FourDbLogicalName, Client>;
  for (const db of FOUR_DB_TARGET_NAMES) {
    const path = join(root, `${prefix}-${db}.sqlite`);
    paths[db] = path;
    clients[db] = createClient({ url: `file:${path}` });
    await createTables(clients[db], db);
  }
  if (includeAnime) {
    await clients["hikari-catalog-principal"].execute({
      sql: 'INSERT INTO "catalog_anime" ("id", "payload") VALUES (?, ?)',
      args: ["anime-1", "from-kitsu"],
    });
  }
  return { paths, clients };
}

async function closeClients(clients: Record<FourDbLogicalName, Client>) {
  for (const client of Object.values(clients)) client.close();
}

test("offline four-db executor transfers staging rows in FK order with checkpoints and bounded pages", async () => {
  const root = mkdtempSync(join(tmpdir(), "hikari-four-db-executor-"));
  const source = await createFourDbFiles(root, "source", true);
  const target = await createFourDbFiles(root, "target", false);
  const checkpointPath = join(root, "checkpoint.json");
  const fingerprint = "a".repeat(64);
  const checkpoint = createCheckpoint(fingerprint, "local-test-run");
  saveCheckpointAtomic(checkpointPath, checkpoint);

  try {
    const summary = await runOfflineFourDbStagingImport({
      sourceDbPaths: source.paths,
      remoteClients: target.clients,
      expectedRowsByTable: expectedRows(),
      checkpoint,
      checkpointPath,
      sourceFingerprintSha256: fingerprint,
      pageSize: 1,
      batchConfig: { ...DEFAULT_BATCH_CONFIG, batchSize: 1 },
      dependencies: {
        rebuildCatalogFts: async (_client, bulkLoad) => {
          await bulkLoad();
          return fakeFtsReport;
        },
      },
    });

    assert.equal(summary.completed, true);
    assert.equal(summary.totals.rows, 1);
    assert.equal(summary.totals.pages, 1);
    assert.equal(checkpoint.state, "completed");
    assert.equal(checkpoint.pendingBatch, null);

    const inserted = await target.clients["hikari-catalog-principal"].execute(
      'SELECT "id", "payload" FROM "catalog_anime"',
    );
    assert.equal(inserted.rows.length, 1);
    assert.equal(inserted.rows[0]?.id, "anime-1");
    assert.equal(inserted.rows[0]?.payload, "from-kitsu");

    const episodeSources = await target.clients["hikari-episodes"].execute(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'episode_sources'",
    );
    assert.equal(episodeSources.rows.length, 0);
  } finally {
    await closeClients(source.clients);
    await closeClients(target.clients);
    rmSync(root, { recursive: true, force: true });
  }
});

test("offline four-db executor stops before writing when a staging row count differs from the manifest", async () => {
  const root = mkdtempSync(join(tmpdir(), "hikari-four-db-count-guard-"));
  const source = await createFourDbFiles(root, "source", true);
  const target = await createFourDbFiles(root, "target", false);
  const checkpointPath = join(root, "checkpoint.json");
  const fingerprint = "b".repeat(64);
  const checkpoint = createCheckpoint(fingerprint, "count-guard-run");
  saveCheckpointAtomic(checkpointPath, checkpoint);
  const mismatched = expectedRows();
  mismatched["hikari-catalog-principal.catalog_anime"] = 0;

  try {
    await assert.rejects(() => runOfflineFourDbStagingImport({
      sourceDbPaths: source.paths,
      remoteClients: target.clients,
      expectedRowsByTable: mismatched,
      checkpoint,
      checkpointPath,
      sourceFingerprintSha256: fingerprint,
      dependencies: {
        rebuildCatalogFts: async (_client, bulkLoad) => {
          await bulkLoad();
          return fakeFtsReport;
        },
      },
    }), /Contagem do staging diverge/);

    const result = await target.clients["hikari-catalog-principal"].execute(
      'SELECT COUNT(*) AS count FROM "catalog_anime"',
    );
    assert.equal(Number(result.rows[0]?.count), 0);
  } finally {
    await closeClients(source.clients);
    await closeClients(target.clients);
    rmSync(root, { recursive: true, force: true });
  }
});

test("checkpoint fingerprint mismatch blocks offline four-db executor", async () => {
  const root = mkdtempSync(join(tmpdir(), "hikari-four-db-fingerprint-"));
  const source = await createFourDbFiles(root, "source", false);
  const target = await createFourDbFiles(root, "target", false);
  const checkpointPath = join(root, "checkpoint.json");
  const checkpoint = createCheckpoint("c".repeat(64), "fingerprint-run");
  saveCheckpointAtomic(checkpointPath, checkpoint);

  try {
    await assert.rejects(() => runOfflineFourDbStagingImport({
      sourceDbPaths: source.paths,
      remoteClients: target.clients,
      expectedRowsByTable: expectedRows(),
      checkpoint,
      checkpointPath,
      sourceFingerprintSha256: "d".repeat(64),
    }), /fingerprints de origem diferentes/);
  } finally {
    await closeClients(source.clients);
    await closeClients(target.clients);
    rmSync(root, { recursive: true, force: true });
  }
});

test("expected table counts are mapped to all four separate databases", () => {
  const mapped = buildExpectedOfflineRowsByTable({
    catalog: { animes: 1, aliases: 2, idAliases: 3, total: 6 },
    entities: {
      characters: 4,
      people: 5,
      studios: 6,
      companies: 7,
      animeCharacters: 8,
      characterVoiceActors: 9,
      animeStaff: 10,
      animeStudios: 11,
      animeCompanies: 12,
      total: 72,
    },
    episodes: { seasons: 13, episodes: 14, rawAuditKitsuEpisodes: 15, totalNormalized: 27 },
    publicRead: {
      publicAnimeProjection: 16,
      publicAnimeAliasProjection: 17,
      publicEpisodeProjection: 18,
      total: 51,
    },
  });

  assert.equal(mapped["hikari-catalog-principal.catalog_anime"], 1);
  assert.equal(mapped["hikari-entities.character_voice_actor"], 9);
  assert.equal(mapped["hikari-episodes.catalog_episode"], 14);
  assert.equal(mapped["hikari-public-read.public_episode_projection"], 18);
  assert.equal(Object.keys(mapped).length, 17);
});

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient, type Client, type InStatement } from "@libsql/client/node";
import test from "node:test";
import {
  createCheckpoint,
  prepareOfflineStagingStatementSource,
  runTableBatchesWithCheckpoint,
  splitStatementsIntoConservativeBatches,
  REAL_EXECUTION_LOCKED_PENDING_AUDIT,
  type FourDbLogicalName,
  type OfflinePreparationReport,
} from "../src/lib/kitsu-import/offline-four-db";
import {
  executeOfflineFourDbRemoteImport,
  restoreMissingCatalogSearchTriggers,
  verifyRemoteReplacementSchemas,
} from "../src/lib/kitsu-import/offline-four-db-remote-import";
import {
  executeTursoBatchAtomically,
  reconcileTursoBatch,
} from "../src/lib/kitsu-import/turso-remote-batch";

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

test("remote executor hard lock rejects a valid request before opening any target", async () => {
  assert.equal(REAL_EXECUTION_LOCKED_PENDING_AUDIT, true);
  const fingerprint = "c".repeat(64);
  const preparation = {
    ok: true,
    sourceFingerprintSha256: fingerprint,
    staging: {
      keptOnDisk: true,
      catalogDbPath: "/tmp/not-opened-catalog.sqlite",
      entitiesDbPath: "/tmp/not-opened-entities.sqlite",
      episodesDbPath: "/tmp/not-opened-episodes.sqlite",
      publicReadDbPath: "/tmp/not-opened-public-read.sqlite",
    },
  } as unknown as OfflinePreparationReport;

  await assert.rejects(
    () => executeOfflineFourDbRemoteImport({
      preparation,
      targets,
      checkpoint: createCheckpoint(fingerprint),
      checkpointPath: "/tmp/unused-locked-checkpoint.json",
    }),
    /REAL_EXECUTION_LOCKED_PENDING_AUDIT=true/,
  );
});

const DATABASES: readonly FourDbLogicalName[] = [
  "hikari-catalog-principal",
  "hikari-entities",
  "hikari-episodes",
  "hikari-public-read",
];

async function createSchemaClients(
  directory: string,
  side: "staging" | "remote",
  omitCatalogTrigger = false,
): Promise<Record<FourDbLogicalName, Client>> {
  const clients = {} as Record<FourDbLogicalName, Client>;
  for (const db of DATABASES) {
    const client = createClient({ url: `file:${join(directory, `${side}-${db}.db`)}` });
    clients[db] = client;
    await client.execute(`CREATE TABLE sample (id TEXT PRIMARY KEY, title TEXT NOT NULL)`);
    await client.execute(`CREATE INDEX sample_title_idx ON sample(title)`);
    if (db === "hikari-catalog-principal" && !(side === "remote" && omitCatalogTrigger)) {
      await client.execute(`CREATE TRIGGER sample_ai AFTER INSERT ON sample BEGIN UPDATE sample SET title = NEW.title WHERE id = NEW.id; END`);
    }
  }
  return clients;
}

async function closeClients(clients: Record<FourDbLogicalName, Client>): Promise<void> {
  await Promise.all(Object.values(clients).map((client) => client.close()));
}

async function createFtsRecoveryClient(path: string): Promise<Client> {
  const client = createClient({ url: `file:${path}` });
  await client.execute(`CREATE TABLE catalog_anime (
    id TEXT PRIMARY KEY,
    search_blob TEXT,
    title_norm TEXT,
    title TEXT,
    titleRomaji TEXT,
    titleEnglish TEXT,
    titleNative TEXT
  )`);
  await client.execute(`CREATE TABLE anime_alias (
    anime_id TEXT NOT NULL,
    alias TEXT,
    alias_norm TEXT
  )`);
  await client.execute(`CREATE VIRTUAL TABLE catalog_anime_fts USING fts5(
    "anime_id" UNINDEXED,
    "combined_text",
    tokenize = 'trigram remove_diacritics 1'
  )`);
  return client;
}

test("FTS recovery recreates only missing canonical triggers and is idempotent", async () => {
  const directory = mkdtempSync(join(tmpdir(), "hikari-fts-recovery-"));
  const staging = await createFtsRecoveryClient(join(directory, "staging.db"));
  const remote = await createFtsRecoveryClient(join(directory, "remote.db"));
  try {
    const recovered = await restoreMissingCatalogSearchTriggers(remote, staging);
    assert.deepEqual(recovered, [
      "catalog_anime_fts_ai",
      "catalog_anime_fts_au",
      "catalog_anime_fts_ad",
      "anime_alias_fts_ai",
      "anime_alias_fts_au",
      "anime_alias_fts_ad",
    ]);
    const secondRun = await restoreMissingCatalogSearchTriggers(remote, staging);
    assert.deepEqual(secondRun, [], "a second recovery must make no DDL changes");
    const triggers = await remote.execute(
      "SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name",
    );
    assert.equal(triggers.rows.length, 6);
  } finally {
    await Promise.all([staging.close(), remote.close()]);
    rmSync(directory, { recursive: true, force: true });
  }
});

test("FTS recovery refuses to overwrite an existing trigger with different SQL", async () => {
  const directory = mkdtempSync(join(tmpdir(), "hikari-fts-conflict-"));
  const staging = await createFtsRecoveryClient(join(directory, "staging.db"));
  const remote = await createFtsRecoveryClient(join(directory, "remote.db"));
  try {
    await remote.execute(`CREATE TRIGGER catalog_anime_fts_ai
      AFTER INSERT ON catalog_anime BEGIN SELECT 1; END`);
    await assert.rejects(
      () => restoreMissingCatalogSearchTriggers(remote, staging),
      /definição existente do trigger catalog_anime_fts_ai diverge/,
    );
    const result = await remote.execute(
      "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'catalog_anime_fts_ai'",
    );
    assert.match(String(result.rows[0]?.sql ?? ""), /SELECT 1/);
  } finally {
    await Promise.all([staging.close(), remote.close()]);
    rmSync(directory, { recursive: true, force: true });
  }
});

test("FTS recovery refuses to create triggers when a backing table differs", async () => {
  const directory = mkdtempSync(join(tmpdir(), "hikari-fts-schema-mismatch-"));
  const staging = await createFtsRecoveryClient(join(directory, "staging.db"));
  const remote = await createFtsRecoveryClient(join(directory, "remote.db"));
  try {
    await remote.execute("DROP TABLE anime_alias");
    await remote.execute("CREATE TABLE anime_alias (anime_id TEXT, alias TEXT)");
    await assert.rejects(
      () => restoreMissingCatalogSearchTriggers(remote, staging),
      /tabela-base anime_alias ausente ou divergente/,
    );
    const result = await remote.execute(
      "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'trigger'",
    );
    assert.equal(Number(result.rows[0]?.count ?? 0), 0);
  } finally {
    await Promise.all([staging.close(), remote.close()]);
    rmSync(directory, { recursive: true, force: true });
  }
});


test("paged staging source orders composite primary keys and bounds batches", async () => {
  const directory = mkdtempSync(join(tmpdir(), "hikari-paged-staging-"));
  const client = createClient({ url: `file:${join(directory, "source.db")}` });
  const config = {
    batchSize: 2,
    maxStatementsPerBatch: 2,
    maxParamsPerBatch: 100,
    maxPayloadBytesPerBatch: 16_384,
  };
  await client.execute(
    "CREATE TABLE sample (part_a TEXT COLLATE NOCASE NOT NULL, part_b INTEGER NOT NULL, value TEXT, PRIMARY KEY (part_a COLLATE BINARY, part_b))",
  );
  for (const row of [
    ["b", 2, "b2"],
    ["a", 2, "a2"],
    ["a", 1, "a1"],
    ["A", 1, "A1"],
    ["b", 1, "b1"],
    ["c", 1, "c1"],
  ]) {
    await client.execute({
      sql: "INSERT INTO sample (part_a, part_b, value) VALUES (?, ?, ?)",
      args: row as [string, number, string],
    });
  }
  const transaction = await client.transaction("read");
  try {
    const source = await prepareOfflineStagingStatementSource(
      transaction,
      "hikari-entities",
      "sample",
      config,
    );
    const statements: InStatement[] = [];
    for await (const statement of source.iterateStatements()) statements.push(statement);

    assert.equal(source.statementCount, 6);
    assert.equal(source.batchCount, 3);
    assert.equal(splitStatementsIntoConservativeBatches(statements, config).length, source.batchCount);
    const repeatedStatements: InStatement[] = [];
    for await (const statement of source.iterateStatements()) repeatedStatements.push(statement);
    assert.deepEqual(repeatedStatements, statements);
    assert.deepEqual(
      statements.map((statement) => (typeof statement === "string" || !Array.isArray(statement.args) ? [] : statement.args.slice(0, 2))),
      [["A", 1], ["a", 1], ["a", 2], ["b", 1], ["b", 2], ["c", 1]],
    );
  } finally {
    await transaction.rollback();
    await client.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("checkpoint executor consumes paginated statements without materializing the table", async () => {
  const directory = mkdtempSync(join(tmpdir(), "hikari-paged-executor-"));
  const client = createClient({ url: `file:${join(directory, "source.db")}` });
  await client.execute(
    "CREATE TABLE sample (id INTEGER PRIMARY KEY, value TEXT NOT NULL)",
  );
  for (let id = 1; id <= 5; id += 1) {
    await client.execute({
      sql: "INSERT INTO sample (id, value) VALUES (?, ?)",
      args: [id, `value-${id}`],
    });
  }
  const transaction = await client.transaction("read");
  try {
    const batchConfig = {
      batchSize: 2,
      maxStatementsPerBatch: 2,
      maxParamsPerBatch: 100,
      maxPayloadBytesPerBatch: 16_384,
    };
    const statementSource = await prepareOfflineStagingStatementSource(
      transaction,
      "hikari-entities",
      "sample",
      batchConfig,
    );
    const checkpoint = createCheckpoint("d".repeat(64));
    const executed: Array<{ index: number; rows: number }> = [];
    const result = await runTableBatchesWithCheckpoint({
      db: "hikari-entities",
      table: "sample",
      statementSource,
      batchConfig,
      checkpoint,
      checkpointPath: join(directory, "checkpoint.json"),
      reconcileBatch: async () => "unknown",
      executeBatch: async (batch, index) => {
        executed.push({ index, rows: batch.length });
      },
    });

    assert.deepEqual(executed, [
      { index: 0, rows: 2 },
      { index: 1, rows: 2 },
      { index: 2, rows: 1 },
    ]);
    assert.equal(result.executedBatches, 3);
    assert.equal(result.rowsWritten, 5);
    assert.deepEqual(checkpoint.completedTables, ["hikari-entities:sample"]);
  } finally {
    await transaction.rollback();
    await client.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("paged staging source rejects a table without a primary key", async () => {
  const directory = mkdtempSync(join(tmpdir(), "hikari-paged-no-pk-"));
  const client = createClient({ url: `file:${join(directory, "source.db")}` });
  await client.execute("CREATE TABLE no_pk (value TEXT)");
  const transaction = await client.transaction("read");
  try {
    await assert.rejects(
      () => prepareOfflineStagingStatementSource(transaction, "hikari-entities", "no_pk"),
      /não possui chave primária/,
    );
  } finally {
    await transaction.rollback();
    await client.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("paged staging source rejects nullable composite primary-key values", async () => {
  const directory = mkdtempSync(join(tmpdir(), "hikari-paged-null-pk-"));
  const client = createClient({ url: `file:${join(directory, "source.db")}` });
  await client.execute("CREATE TABLE nullable_pk (part_a TEXT, part_b TEXT, PRIMARY KEY (part_a, part_b))");
  await client.execute("INSERT INTO nullable_pk (part_a, part_b) VALUES (NULL, 'x')");
  const transaction = await client.transaction("read");
  try {
    await assert.rejects(
      () => prepareOfflineStagingStatementSource(transaction, "hikari-entities", "nullable_pk"),
      /chave primária nula/,
    );
  } finally {
    await transaction.rollback();
    await client.close();
    rmSync(directory, { recursive: true, force: true });
  }
});


test("local SQLite batch transaction commits atomically and reconciliation distinguishes complete, absent and partial batches", async () => {
  const directory = mkdtempSync(join(tmpdir(), "hikari-remote-batch-reconcile-"));
  const client = createClient({ url: `file:${join(directory, "target.db")}` });
  try {
    await client.execute("CREATE TABLE catalog_anime (id TEXT PRIMARY KEY, title TEXT NOT NULL, hidden INTEGER NOT NULL)");
    const committedBatch: InStatement[] = [
      { sql: "INSERT INTO catalog_anime (id, title, hidden) VALUES (?, ?, ?)", args: ["a", "Alpha", 0] },
      { sql: "INSERT INTO catalog_anime (id, title, hidden) VALUES (?, ?, ?)", args: ["b", "Beta", 1] },
    ];
    await executeTursoBatchAtomically(client, committedBatch);
    assert.equal(await reconcileTursoBatch(client, committedBatch), "committed");

    const absentBatch: InStatement[] = [
      { sql: "INSERT INTO catalog_anime (id, title, hidden) VALUES (?, ?, ?)", args: ["c", "Gamma", 0] },
      { sql: "INSERT INTO catalog_anime (id, title, hidden) VALUES (?, ?, ?)", args: ["d", "Delta", 0] },
    ];
    assert.equal(await reconcileTursoBatch(client, absentBatch), "not_committed");

    await client.execute(absentBatch[0]!);
    assert.equal(await reconcileTursoBatch(client, absentBatch), "unknown", "a partially present batch must never be replayed");

    const conflictingBatch: InStatement[] = [
      { sql: "INSERT INTO catalog_anime (id, title, hidden) VALUES (?, ?, ?)", args: ["a", "Different title", 0] },
    ];
    assert.equal(await reconcileTursoBatch(client, conflictingBatch), "unknown", "a key collision with different values is ambiguous");
  } finally {
    await client.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("local SQLite batch executor rolls back the whole batch after a statement failure", async () => {
  const directory = mkdtempSync(join(tmpdir(), "hikari-remote-batch-atomic-"));
  const client = createClient({ url: `file:${join(directory, "target.db")}` });
  try {
    await client.execute("CREATE TABLE sample (id TEXT PRIMARY KEY, value TEXT NOT NULL)");
    const failingBatch: InStatement[] = [
      { sql: "INSERT INTO sample (id, value) VALUES (?, ?)", args: ["first", "one"] },
      { sql: "INSERT INTO sample (id, value) VALUES (?, ?)", args: ["first", "duplicate"] },
    ];
    await assert.rejects(() => executeTursoBatchAtomically(client, failingBatch));
    const result = await client.execute("SELECT COUNT(*) AS count FROM sample");
    assert.equal(Number(result.rows[0]?.count ?? -1), 0, "the first statement must be rolled back with the failed second statement");
  } finally {
    await client.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("remote schema preflight accepts exact staging schema across all four databases", async () => {
  const directory = mkdtempSync(join(tmpdir(), "hikari-schema-preflight-"));
  const staging = await createSchemaClients(directory, "staging");
  const remote = await createSchemaClients(directory, "remote");
  try {
    await verifyRemoteReplacementSchemas(remote, staging);
  } finally {
    await closeClients(staging);
    await closeClients(remote);
    rmSync(directory, { recursive: true, force: true });
  }
});

test("remote schema preflight rejects a missing FTS/search trigger without recreating it", async () => {
  const directory = mkdtempSync(join(tmpdir(), "hikari-schema-preflight-"));
  const staging = await createSchemaClients(directory, "staging");
  const remote = await createSchemaClients(directory, "remote", true);
  try {
    await assert.rejects(
      () => verifyRemoteReplacementSchemas(remote, staging),
      /Schema remoto incompatível em hikari-catalog-principal \(ausentes: trigger sample_ai\)/,
    );
    const result = await remote["hikari-catalog-principal"].execute(
      "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'sample_ai'",
    );
    assert.equal(result.rows.length, 0, "preflight must not recreate a missing trigger");
  } finally {
    await closeClients(staging);
    await closeClients(remote);
    rmSync(directory, { recursive: true, force: true });
  }
});

test("remote schema preflight rejects changed columns and indexes before replacement", async () => {
  const directory = mkdtempSync(join(tmpdir(), "hikari-schema-preflight-"));
  const staging = await createSchemaClients(directory, "staging");
  const remote = await createSchemaClients(directory, "remote");
  try {
    await remote["hikari-episodes"].execute("DROP INDEX sample_title_idx");
    await remote["hikari-episodes"].execute("ALTER TABLE sample ADD COLUMN extra TEXT");
    await assert.rejects(
      () => verifyRemoteReplacementSchemas(remote, staging),
      /Schema remoto incompatível em hikari-episodes/,
    );
  } finally {
    await closeClients(staging);
    await closeClients(remote);
    rmSync(directory, { recursive: true, force: true });
  }
});

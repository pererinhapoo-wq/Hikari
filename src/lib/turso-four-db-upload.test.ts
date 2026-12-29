import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createClient, type Client } from "@libsql/client/node";
import {
  CATALOG_FTS5_COMBINED_TEXT_EXPR,
  FOUR_DB_CONFIRMATION_TOKEN,
  FOUR_DB_TARGET_NAMES,
  compareSchemaObjects,
  decodeSqlValue,
  encodeSqlValue,
  type FourDbLogicalName,
  type LocalDbSnapshot,
  type SchemaObjectEntry,
} from "./turso-four-db-upload";
import {
  runCatalogFts5Rebuild,
  runFourDbBatchUpload,
  runFourDbPreflight,
  runFourDbReconcileBatch,
  runFourDbReset,
  runFourDbSchemaCheck,
  runFourDbVerification,
  validateAllFourDbTargets,
  type TursoServerDependencies,
} from "./turso-four-db-upload.server";
import {
  runFourDbUploadWorkflow,
  type BatchReaderAdapter,
} from "./turso-four-db-upload.client";

const SCHEMA_STATEMENTS: Record<FourDbLogicalName, string[]> = {
  "hikari-catalog-principal": [
    `CREATE TABLE "_turso_migrations" ("version" INTEGER PRIMARY KEY, "name" TEXT NOT NULL)`,
    `CREATE TABLE "turso_sync_state" ("entity" TEXT PRIMARY KEY, "status" TEXT NOT NULL)`,
    `CREATE TABLE "catalog_anime" (
      "id" TEXT PRIMARY KEY,
      "title" TEXT NOT NULL,
      "titleRomaji" TEXT,
      "titleEnglish" TEXT,
      "titleNative" TEXT,
      "title_norm" TEXT NOT NULL DEFAULT '',
      "search_blob" TEXT NOT NULL DEFAULT '',
      "raw_blob" BLOB
    )`,
    `CREATE TABLE "anime_alias" (
      "anime_id" TEXT NOT NULL,
      "alias_norm" TEXT NOT NULL,
      "alias" TEXT NOT NULL,
      PRIMARY KEY ("anime_id", "alias_norm"),
      FOREIGN KEY ("anime_id") REFERENCES "catalog_anime"("id")
    )`,
    `CREATE TABLE "catalog_anime_id_alias" (
      "old_id" TEXT PRIMARY KEY,
      "current_id" TEXT NOT NULL,
      FOREIGN KEY ("current_id") REFERENCES "catalog_anime"("id")
    )`,
    `CREATE INDEX "catalog_anime_title_norm_idx" ON "catalog_anime" ("title_norm")`,
    `CREATE VIRTUAL TABLE "catalog_anime_fts" USING fts5("anime_id" UNINDEXED, "combined_text")`,
    `CREATE TRIGGER "catalog_anime_fts_ai" AFTER INSERT ON "catalog_anime" BEGIN
      DELETE FROM "catalog_anime_fts" WHERE "anime_id" = new."id";
      INSERT INTO "catalog_anime_fts" ("anime_id", "combined_text")
      SELECT a."id", ${CATALOG_FTS5_COMBINED_TEXT_EXPR} FROM "catalog_anime" a WHERE a."id" = new."id";
    END`,
    `CREATE TRIGGER "catalog_anime_fts_au" AFTER UPDATE ON "catalog_anime" BEGIN
      DELETE FROM "catalog_anime_fts" WHERE "anime_id" = new."id";
      INSERT INTO "catalog_anime_fts" ("anime_id", "combined_text")
      SELECT a."id", ${CATALOG_FTS5_COMBINED_TEXT_EXPR} FROM "catalog_anime" a WHERE a."id" = new."id";
    END`,
    `CREATE TRIGGER "catalog_anime_fts_ad" AFTER DELETE ON "catalog_anime" BEGIN
      DELETE FROM "catalog_anime_fts" WHERE "anime_id" = old."id";
    END`,
    `CREATE TRIGGER "anime_alias_fts_ai" AFTER INSERT ON "anime_alias" BEGIN
      DELETE FROM "catalog_anime_fts" WHERE "anime_id" = new."anime_id";
      INSERT INTO "catalog_anime_fts" ("anime_id", "combined_text")
      SELECT a."id", ${CATALOG_FTS5_COMBINED_TEXT_EXPR} FROM "catalog_anime" a WHERE a."id" = new."anime_id";
    END`,
    `CREATE TRIGGER "anime_alias_fts_au" AFTER UPDATE ON "anime_alias" BEGIN
      DELETE FROM "catalog_anime_fts" WHERE "anime_id" IN (old."anime_id", new."anime_id");
      INSERT INTO "catalog_anime_fts" ("anime_id", "combined_text")
      SELECT a."id", ${CATALOG_FTS5_COMBINED_TEXT_EXPR} FROM "catalog_anime" a WHERE a."id" IN (old."anime_id", new."anime_id");
    END`,
    `CREATE TRIGGER "anime_alias_fts_ad" AFTER DELETE ON "anime_alias" BEGIN
      DELETE FROM "catalog_anime_fts" WHERE "anime_id" = old."anime_id";
      INSERT INTO "catalog_anime_fts" ("anime_id", "combined_text")
      SELECT a."id", ${CATALOG_FTS5_COMBINED_TEXT_EXPR} FROM "catalog_anime" a WHERE a."id" = old."anime_id";
    END`,
  ],
  "hikari-entities": [
    `CREATE TABLE "_turso_migrations" ("version" INTEGER PRIMARY KEY, "name" TEXT NOT NULL)`,
    `CREATE TABLE "catalog_character" ("id" TEXT PRIMARY KEY, "name" TEXT NOT NULL)`,
    `CREATE TABLE "catalog_studio" ("id" TEXT PRIMARY KEY, "name" TEXT NOT NULL UNIQUE)`,
    `CREATE TABLE "catalog_company" ("id" TEXT PRIMARY KEY, "name" TEXT NOT NULL UNIQUE)`,
    `CREATE TABLE "catalog_person" ("id" TEXT PRIMARY KEY, "name" TEXT NOT NULL)`,
    `CREATE TABLE "anime_character" ("animeId" TEXT NOT NULL, "characterId" TEXT NOT NULL, "role" TEXT, PRIMARY KEY ("animeId", "characterId"), FOREIGN KEY ("characterId") REFERENCES "catalog_character"("id"))`,
    `CREATE TABLE "character_voice_actor" ("animeId" TEXT NOT NULL, "characterId" TEXT NOT NULL, "personId" TEXT NOT NULL, "language" TEXT NOT NULL, PRIMARY KEY ("animeId", "characterId", "personId", "language"))`,
    `CREATE TABLE "anime_studio" ("animeId" TEXT NOT NULL, "studioId" TEXT NOT NULL, PRIMARY KEY ("animeId", "studioId"))`,
    `CREATE TABLE "anime_company" ("animeId" TEXT NOT NULL, "companyId" TEXT NOT NULL, "role" TEXT NOT NULL, PRIMARY KEY ("animeId", "companyId", "role"))`,
    `CREATE TABLE "anime_staff" ("animeId" TEXT NOT NULL, "personId" TEXT NOT NULL, "role" TEXT NOT NULL, PRIMARY KEY ("animeId", "personId", "role"))`,
  ],
  "hikari-episodes": [
    `CREATE TABLE "_turso_migrations" ("version" INTEGER PRIMARY KEY, "name" TEXT NOT NULL)`,
    `CREATE TABLE "turso_sync_state" ("entity" TEXT PRIMARY KEY, "status" TEXT NOT NULL)`,
    `CREATE TABLE "catalog_season" ("animeId" TEXT NOT NULL, "number" INTEGER NOT NULL, "title" TEXT, PRIMARY KEY ("animeId", "number"))`,
    `CREATE TABLE "catalog_episode" ("id" TEXT PRIMARY KEY, "animeId" TEXT NOT NULL, "seasonNumber" INTEGER NOT NULL, "number" INTEGER NOT NULL, "title" TEXT, FOREIGN KEY ("animeId", "seasonNumber") REFERENCES "catalog_season"("animeId", "number"))`,
    `CREATE TABLE "episode_sources" ("id" TEXT PRIMARY KEY, "episodeId" TEXT NOT NULL, FOREIGN KEY ("episodeId") REFERENCES "catalog_episode"("id"))`,
  ],
  "hikari-public-read": [
    `CREATE TABLE "_turso_migrations" ("version" INTEGER PRIMARY KEY, "name" TEXT NOT NULL)`,
    `CREATE TABLE "public_anime_projection" ("anime_id" TEXT PRIMARY KEY, "title" TEXT NOT NULL)`,
    `CREATE TABLE "public_anime_alias_projection" ("old_id" TEXT PRIMARY KEY, "anime_id" TEXT NOT NULL)`,
    `CREATE TABLE "public_episode_projection" ("episode_id" TEXT PRIMARY KEY, "anime_id" TEXT NOT NULL)`,
  ],
};

const EXPECTED_FILE_NAMES: Record<FourDbLogicalName, string> = {
  "hikari-catalog-principal": "catalog.db",
  "hikari-entities": "entities.db",
  "hikari-episodes": "episodes.db",
  "hikari-public-read": "public-read.db",
};

interface TestHarness {
  dir: string;
  dbPaths: Record<FourDbLogicalName, string>;
  deps: TursoServerDependencies;
  readSchema: (db: FourDbLogicalName) => Promise<SchemaObjectEntry[]>;
  buildSnapshot: (db: FourDbLogicalName, rowCounts: Record<string, number>) => Promise<LocalDbSnapshot>;
  cleanup: () => void;
}

async function createTestHarness(): Promise<TestHarness> {
  const dir = mkdtempSync(join(tmpdir(), "hikari-four-db-upload-test-"));
  const dbPaths = {} as Record<FourDbLogicalName, string>;
  const env: Record<string, string> = {};

  const envMap: Record<FourDbLogicalName, [string, string]> = {
    "hikari-catalog-principal": ["TURSO_CATALOG_PRIMARY_DATABASE_URL", "TURSO_CATALOG_PRIMARY_AUTH_TOKEN"],
    "hikari-entities": ["TURSO_ENTITIES_DATABASE_URL", "TURSO_ENTITIES_AUTH_TOKEN"],
    "hikari-episodes": ["TURSO_EPISODES_DATABASE_URL", "TURSO_EPISODES_AUTH_TOKEN"],
    "hikari-public-read": ["TURSO_PUBLIC_READ_DATABASE_URL", "TURSO_PUBLIC_READ_AUTH_TOKEN"],
  };

  for (const db of FOUR_DB_TARGET_NAMES) {
    const filePath = join(dir, `${db}.sqlite`);
    dbPaths[db] = filePath;
    env[envMap[db][0]] = `file:${filePath}`;
    env[envMap[db][1]] = `secret-token-${db}`;

    const client = createClient({ url: `file:${filePath}` });
    try {
      await client.execute("PRAGMA foreign_keys = ON");
      for (const sql of SCHEMA_STATEMENTS[db]) {
        await client.execute(sql);
      }
      await client.execute({
        sql: `INSERT INTO "_turso_migrations" ("version", "name") VALUES (?, ?)`,
        args: [1, "0001_init"],
      });
      if (db === "hikari-catalog-principal" || db === "hikari-episodes") {
        await client.execute({
          sql: `INSERT INTO "turso_sync_state" ("entity", "status") VALUES (?, ?)`,
          args: ["bootstrap", "ok"],
        });
      }
    } finally {
      client.close();
    }
  }

  const clientFactory = (_db: FourDbLogicalName, creds: { url: string }): Client => {
    const client = createClient({ url: creds.url });
    return client;
  };

  const readSchema = async (db: FourDbLogicalName): Promise<SchemaObjectEntry[]> => {
    const client = createClient({ url: `file:${dbPaths[db]}` });
    try {
      const res = await client.execute(
        `SELECT "type", "name", "tbl_name", "sql" FROM "sqlite_master" WHERE "sql" IS NOT NULL AND "type" IN ('table','index','trigger','view') AND "name" NOT LIKE 'sqlite_%' ORDER BY "type","name"`,
      );
      return res.rows.map((r) => ({
        type: String(r.type) as SchemaObjectEntry["type"],
        name: String(r.name),
        table: String(r.tbl_name),
        sql: String(r.sql),
      }));
    } finally {
      client.close();
    }
  };

  const buildSnapshot = async (
    db: FourDbLogicalName,
    rowCounts: Record<string, number>,
  ): Promise<LocalDbSnapshot> => ({
    db,
    fileName: EXPECTED_FILE_NAMES[db],
    fileSizeBytes: 1024,
    sha256: db === "hikari-catalog-principal"
      ? "a".repeat(64)
      : db === "hikari-entities"
        ? "b".repeat(64)
        : db === "hikari-episodes"
          ? "c".repeat(64)
          : "d".repeat(64),
    integrityCheck: "ok",
    foreignKeyViolations: 0,
    schemaObjects: await readSchema(db),
    rowCounts,
    fts5RowCount: db === "hikari-catalog-principal" ? rowCounts.catalog_anime ?? 0 : undefined,
    fts5IntegrityCheck: db === "hikari-catalog-principal" ? "ok" : "not_applicable",
  });

  return {
    dir,
    dbPaths,
    deps: { env, clientFactory, skipHostnameCheckForTests: true },
    readSchema,
    buildSnapshot,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test("target validation enforces distinct Turso hostnames and rejects missing credentials", () => {
  const validEnv = {
    TURSO_CATALOG_PRIMARY_DATABASE_URL: "libsql://hikari-catalog-principal-org.aws-sa-east-1.turso.io",
    TURSO_CATALOG_PRIMARY_AUTH_TOKEN: "t1",
    TURSO_ENTITIES_DATABASE_URL: "libsql://hikari-entities-org.aws-sa-east-1.turso.io",
    TURSO_ENTITIES_AUTH_TOKEN: "t2",
    TURSO_EPISODES_DATABASE_URL: "libsql://hikari-episodes-org.aws-sa-east-1.turso.io",
    TURSO_EPISODES_AUTH_TOKEN: "t3",
    TURSO_PUBLIC_READ_DATABASE_URL: "libsql://hikari-public-read-org.aws-sa-east-1.turso.io",
    TURSO_PUBLIC_READ_AUTH_TOKEN: "t4",
  };
  assert.equal(validateAllFourDbTargets({ env: validEnv }).ok, true);

  // Wrong DB URL mapped to entities slot
  const swapped = {
    ...validEnv,
    TURSO_ENTITIES_DATABASE_URL: "libsql://hikari-public-read-org.aws-sa-east-1.turso.io",
  };
  assert.equal(validateAllFourDbTargets({ env: swapped }).ok, false);

  // Missing secret
  const missing = { ...validEnv, TURSO_EPISODES_AUTH_TOKEN: "" };
  const res = validateAllFourDbTargets({ env: missing });
  assert.equal(res.ok, false);
  assert.match(res.blockers.join(" "), /TURSO_EPISODES_AUTH_TOKEN/);
});

test("encodeSqlValue / decodeSqlValue round-trips binary Uint8Array and bigint losslessly", () => {
  const bytes = new Uint8Array([0, 1, 2, 127, 128, 255]);
  const encodedBytes = encodeSqlValue(bytes);
  const decodedBytes = decodeSqlValue(encodedBytes);
  assert.ok(decodedBytes instanceof Uint8Array);
  assert.deepEqual(Array.from(decodedBytes), Array.from(bytes));

  const big = BigInt("900719925474099312345");
  const encodedBig = encodeSqlValue(big);
  assert.equal(decodeSqlValue(encodedBig), big);
  assert.equal(decodeSqlValue(encodeSqlValue(null)), null);
  assert.equal(decodeSqlValue(encodeSqlValue("hikari")), "hikari");
  assert.equal(decodeSqlValue(encodeSqlValue(42)), 42);
});

test("preflight reports real DB metadata and never exposes credentials or URLs", async () => {
  const h = await createTestHarness();
  try {
    const preflight = await runFourDbPreflight(h.deps);
    assert.equal(preflight.ok, true);
    assert.equal(preflight.databases.length, 4);
    const serialized = JSON.stringify(preflight);
    assert.ok(!serialized.includes("secret-token-"));
    assert.ok(!serialized.includes("file:"));
    const catalog = preflight.databases.find((d) => d.db === "hikari-catalog-principal")!;
    assert.equal(catalog.fts5Present, true);
    assert.equal(catalog.triggerCount, 6);
  } finally {
    h.cleanup();
  }
});

test("schema check passes on parity and fails closed on drift or missing trigger", async () => {
  const h = await createTestHarness();
  try {
    const snapshots = {
      "hikari-catalog-principal": await h.buildSnapshot("hikari-catalog-principal", {
        catalog_anime: 0,
        anime_alias: 0,
        catalog_anime_id_alias: 0,
      }),
      "hikari-entities": await h.buildSnapshot("hikari-entities", {
        catalog_character: 0,
        catalog_studio: 0,
        catalog_company: 0,
        catalog_person: 0,
        anime_character: 0,
        character_voice_actor: 0,
        anime_studio: 0,
        anime_company: 0,
        anime_staff: 0,
      }),
      "hikari-episodes": await h.buildSnapshot("hikari-episodes", {
        catalog_season: 0,
        catalog_episode: 0,
      }),
      "hikari-public-read": await h.buildSnapshot("hikari-public-read", {
        public_anime_projection: 0,
        public_anime_alias_projection: 0,
        public_episode_projection: 0,
      }),
    };

    const okCheck = await runFourDbSchemaCheck({ snapshots }, h.deps);
    assert.equal(okCheck.ok, true);

    // Drop a trigger on remote catalog -> schema check must fail closed!
    const cat = createClient({ url: `file:${h.dbPaths["hikari-catalog-principal"]}` });
    await cat.execute(`DROP TRIGGER "anime_alias_fts_ad"`);
    cat.close();

    const failCheck = await runFourDbSchemaCheck({ snapshots }, h.deps);
    assert.equal(failCheck.ok, false);
    const catDiff = failCheck.results.find((r) => r.db === "hikari-catalog-principal")!;
    assert.equal(catDiff.compatible, false);
    assert.ok(catDiff.missing.includes("trigger anime_alias_fts_ad"));

    // Reset must also refuse when schema drifted
    const resetRefused = await runFourDbReset(
      {
        confirmationToken: FOUR_DB_CONFIRMATION_TOKEN,
        runId: "run-drift-check-1",
        sourceFingerprintSha256: "e".repeat(64),
        db: "hikari-catalog-principal",
        snapshot: snapshots["hikari-catalog-principal"],
      },
      h.deps,
    );
    assert.equal(resetRefused.ok, false);

    // Pure compareSchemaObjects preserves control tables
    const diff = compareSchemaObjects("hikari-entities", snapshots["hikari-entities"].schemaObjects, [
      ...snapshots["hikari-entities"].schemaObjects,
      { type: "table", name: "_turso_migrations", table: "_turso_migrations", sql: "CREATE TABLE _turso_migrations (v INT)" },
    ]);
    assert.equal(diff.compatible, true);
  } finally {
    h.cleanup();
  }
});

test("full lifecycle: FK-safe reset, atomic batching, rollback, reconciliation, FTS5 rebuild, and final verification", async () => {
  const h = await createTestHarness();
  try {
    // Seed old data + control tables to confirm reset clears content and keeps control rows
    const seedCat = createClient({ url: `file:${h.dbPaths["hikari-catalog-principal"]}` });
    await seedCat.execute(`INSERT INTO "catalog_anime" ("id", "title") VALUES ('old-1', 'Old Anime')`);
    await seedCat.execute(`INSERT INTO "anime_alias" ("anime_id", "alias_norm", "alias") VALUES ('old-1', 'old', 'Old')`);
    seedCat.close();

    const seedEp = createClient({ url: `file:${h.dbPaths["hikari-episodes"]}` });
    await seedEp.execute(`INSERT INTO "catalog_season" ("animeId", "number", "title") VALUES ('old-1', 1, 'S1')`);
    await seedEp.execute(`INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title") VALUES ('ep-old', 'old-1', 1, 1, 'Old Ep')`);
    await seedEp.execute(`INSERT INTO "episode_sources" ("id", "episodeId") VALUES ('src-old', 'ep-old')`);
    seedEp.close();

    const catSnapshot = await h.buildSnapshot("hikari-catalog-principal", {
      catalog_anime: 2,
      anime_alias: 1,
      catalog_anime_id_alias: 1,
    });

    // Reset catalog & episodes in FK-safe order
    const resetCat = await runFourDbReset(
      {
        confirmationToken: FOUR_DB_CONFIRMATION_TOKEN,
        runId: "run-full-001",
        sourceFingerprintSha256: "1".repeat(64),
        db: "hikari-catalog-principal",
        snapshot: catSnapshot,
      },
      h.deps,
    );
    assert.equal(resetCat.ok, true);
    assert.equal(resetCat.triggersPreserved, 6);

    const resetEp = await runFourDbReset(
      {
        confirmationToken: FOUR_DB_CONFIRMATION_TOKEN,
        runId: "run-full-001",
        sourceFingerprintSha256: "1".repeat(64),
        db: "hikari-episodes",
        snapshot: await h.buildSnapshot("hikari-episodes", { catalog_season: 1, catalog_episode: 1 }),
      },
      h.deps,
    );
    assert.equal(resetEp.ok, true);

    // Control tables must survive reset!
    const checkCtrl = createClient({ url: `file:${h.dbPaths["hikari-catalog-principal"]}` });
    const migCnt = await checkCtrl.execute(`SELECT COUNT(*) AS cnt FROM "_turso_migrations"`);
    const syncCnt = await checkCtrl.execute(`SELECT COUNT(*) AS cnt FROM "turso_sync_state"`);
    assert.equal(Number(migCnt.rows[0]?.cnt), 1);
    assert.equal(Number(syncCnt.rows[0]?.cnt), 1);
    checkCtrl.close();

    // Upload catalog_anime with a binary blob
    const animeBatch = {
      runId: "run-full-001",
      db: "hikari-catalog-principal" as const,
      table: "catalog_anime",
      batchIndex: 0,
      columns: ["id", "title", "titleRomaji", "title_norm", "search_blob", "raw_blob"],
      rows: [
        ["kitsu-1", "Frieren", "Sousou no Frieren", "frieren", "frieren sousou", encodeSqlValue(new Uint8Array([9, 8, 7]))],
        ["kitsu-2", "Cowboy Bebop", "Cowboy Bebop", "cowboy bebop", "cowboy bebop", null],
      ],
    };
    const batchOk = await runFourDbBatchUpload(animeBatch, h.deps);
    assert.equal(batchOk.ok, true);
    assert.equal(batchOk.insertedRows, 2);

    // Reconciling committed batch returns "committed"
    const recCommitted = await runFourDbReconcileBatch(animeBatch, h.deps);
    assert.equal(recCommitted.status, "committed");

    // Atomic rollback test: one new row + one duplicate PK -> NEITHER should persist!
    const badBatch = {
      runId: "run-full-001",
      db: "hikari-catalog-principal" as const,
      table: "catalog_anime",
      batchIndex: 1,
      columns: ["id", "title"],
      rows: [
        ["kitsu-999", "Should Roll Back"],
        ["kitsu-1", "Duplicate PK"],
      ],
    };
    const badRes = await runFourDbBatchUpload(badBatch, h.deps);
    assert.equal(badRes.ok, false);
    assert.equal(badRes.classification, "permanent");
    const recBad = await runFourDbReconcileBatch(
      { ...badBatch, rows: [["kitsu-999", "Should Roll Back"]] },
      h.deps,
    );
    assert.equal(recBad.status, "not_committed");

    // Reject unallowlisted table
    const forbiddenTable = await runFourDbBatchUpload(
      {
        runId: "run-full-001",
        db: "hikari-entities",
        table: "catalog_anime",
        batchIndex: 0,
        columns: ["id", "title"],
        rows: [["x", "y"]],
      },
      h.deps,
    );
    assert.equal(forbiddenTable.ok, false);
    assert.equal(forbiddenTable.classification, "permanent");

    // Insert alias & id alias
    assert.equal(
      (
        await runFourDbBatchUpload(
          {
            runId: "run-full-001",
            db: "hikari-catalog-principal",
            table: "anime_alias",
            batchIndex: 0,
            columns: ["anime_id", "alias_norm", "alias"],
            rows: [["kitsu-1", "beyond journeys end", "Beyond Journey's End"]],
          },
          h.deps,
        )
      ).ok,
      true,
    );
    assert.equal(
      (
        await runFourDbBatchUpload(
          {
            runId: "run-full-001",
            db: "hikari-catalog-principal",
            table: "catalog_anime_id_alias",
            batchIndex: 0,
            columns: ["old_id", "current_id"],
            rows: [["1", "kitsu-1"]],
          },
          h.deps,
        )
      ).ok,
      true,
    );

    // Rebuild FTS5 & verify search works
    const fts = await runCatalogFts5Rebuild(
      { runId: "run-full-001", expectedAnimeCount: 2 },
      h.deps,
    );
    assert.equal(fts.ok, true);
    assert.equal(fts.indexedRows, 2);
    assert.equal(fts.triggersExactMatch, true);

    const catCheck = createClient({ url: `file:${h.dbPaths["hikari-catalog-principal"]}` });
    const matchRes = await catCheck.execute(
      `SELECT "anime_id" FROM "catalog_anime_fts" WHERE "catalog_anime_fts" MATCH 'beyond'`,
    );
    assert.equal(matchRes.rows.length, 1);
    assert.equal(String(matchRes.rows[0]?.anime_id), "kitsu-1");
    catCheck.close();

    // Verify all 4 DBs: mismatch fails, exact match passes!
    const verifyFail = await runFourDbVerification(
      {
        runId: "run-full-001",
        expectedCounts: {
          "hikari-catalog-principal": { catalog_anime: 99, anime_alias: 1, catalog_anime_id_alias: 1 },
          "hikari-entities": {},
          "hikari-episodes": {},
          "hikari-public-read": {},
        },
        expectedFts5Count: 2,
      },
      h.deps,
    );
    assert.equal(verifyFail.verified, false);

    const verifyOk = await runFourDbVerification(
      {
        runId: "run-full-001",
        expectedCounts: {
          "hikari-catalog-principal": { catalog_anime: 2, anime_alias: 1, catalog_anime_id_alias: 1 },
          "hikari-entities": {
            catalog_character: 0,
            catalog_studio: 0,
            catalog_company: 0,
            catalog_person: 0,
            anime_character: 0,
            character_voice_actor: 0,
            anime_studio: 0,
            anime_company: 0,
            anime_staff: 0,
          },
          "hikari-episodes": { catalog_season: 0, catalog_episode: 0 },
          "hikari-public-read": {
            public_anime_projection: 0,
            public_anime_alias_projection: 0,
            public_episode_projection: 0,
          },
        },
        expectedFts5Count: 2,
      },
      h.deps,
    );
    assert.equal(verifyOk.verified, true);
  } finally {
    h.cleanup();
  }
});

test("client workflow reconciles ambiguous timeout mid-batch and verifies all 4 DBs without duplicates", async () => {
  const h = await createTestHarness();
  const originalFetch = globalThis.fetch;
  let injectedTimeout = false;
  let reconcileCalled = false;

  try {
    const snapshots = {
      "hikari-catalog-principal": await h.buildSnapshot("hikari-catalog-principal", {
        catalog_anime: 2,
        anime_alias: 0,
        catalog_anime_id_alias: 0,
      }),
      "hikari-entities": await h.buildSnapshot("hikari-entities", {
        catalog_character: 1,
        catalog_studio: 0,
        catalog_company: 0,
        catalog_person: 0,
        anime_character: 0,
        character_voice_actor: 0,
        anime_studio: 0,
        anime_company: 0,
        anime_staff: 0,
      }),
      "hikari-episodes": await h.buildSnapshot("hikari-episodes", {
        catalog_season: 1,
        catalog_episode: 1,
      }),
      "hikari-public-read": await h.buildSnapshot("hikari-public-read", {
        public_anime_projection: 1,
        public_anime_alias_projection: 0,
        public_episode_projection: 1,
      }),
    };

    const dataByTable: Record<string, { columns: string[]; rows: Array<Array<string | number | null>> }> = {
      "hikari-catalog-principal:catalog_anime": {
        columns: ["id", "title"],
        rows: [
          ["kitsu-10", "Solo Leveling"],
          ["kitsu-11", "Dandadan"],
        ],
      },
      "hikari-entities:catalog_character": {
        columns: ["id", "name"],
        rows: [["kitsu-char-1", "Sung Jinwoo"]],
      },
      "hikari-episodes:catalog_season": {
        columns: ["animeId", "number", "title"],
        rows: [["kitsu-10", 1, "Season 1"]],
      },
      "hikari-episodes:catalog_episode": {
        columns: ["id", "animeId", "seasonNumber", "number", "title"],
        rows: [["kitsu-ep-10-1", "kitsu-10", 1, 1, "Ep 1"]],
      },
      "hikari-public-read:public_anime_projection": {
        columns: ["anime_id", "title"],
        rows: [["kitsu-10", "Solo Leveling"]],
      },
      "hikari-public-read:public_episode_projection": {
        columns: ["episode_id", "anime_id"],
        rows: [["kitsu-ep-10-1", "kitsu-10"]],
      },
    };

    const reader: BatchReaderAdapter = {
      prepareTable: async (db, table) => {
        const entry = dataByTable[`${db}:${table}`];
        return { columns: entry?.columns ?? ["id"], totalRows: entry?.rows.length ?? 0 };
      },
      readNextBatch: async (db, table, batchIndex) => {
        const entry = dataByTable[`${db}:${table}`];
        if (!entry || batchIndex > 0) {
          return { columns: entry?.columns ?? ["id"], rows: [], done: true, processedRows: 0, totalRows: 0 };
        }
        return {
          columns: entry.columns,
          rows: entry.rows,
          done: true,
          processedRows: entry.rows.length,
          totalRows: entry.rows.length,
        };
      },
    };

    // Route client fetch calls straight into the real server engine over the 4 temp SQLite DBs.
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;

      if (url.endsWith("/schema-check")) {
        const res = await runFourDbSchemaCheck(body, h.deps);
        return Response.json(res, { status: res.ok ? 200 : 409 });
      }
      if (url.endsWith("/reset")) {
        const res = await runFourDbReset(body, h.deps);
        return Response.json(res, { status: res.ok ? 200 : 409 });
      }
      if (url.endsWith("/batch")) {
        // Actually commit the first catalog batch, then simulate a dropped HTTP response (504)!
        const res = await runFourDbBatchUpload(body, h.deps);
        if (!injectedTimeout && body.db === "hikari-catalog-principal" && body.table === "catalog_anime") {
          injectedTimeout = true;
          return Response.json(
            { ok: false, error: "Gateway timeout", classification: "ambiguous" },
            { status: 504 },
          );
        }
        return Response.json(res, { status: res.ok ? 200 : 400 });
      }
      if (url.endsWith("/reconcile")) {
        reconcileCalled = true;
        const res = await runFourDbReconcileBatch(body, h.deps);
        return Response.json(res, { status: 200 });
      }
      if (url.endsWith("/fts5-rebuild")) {
        const res = await runCatalogFts5Rebuild(body, h.deps);
        return Response.json(res, { status: res.ok ? 200 : 500 });
      }
      if (url.endsWith("/verify")) {
        const res = await runFourDbVerification(body, h.deps);
        return Response.json(res, { status: res.verified ? 200 : 409 });
      }
      return Response.json({ ok: false, error: `Unknown endpoint ${url}` }, { status: 404 });
    }) as typeof fetch;

    const result = await runFourDbUploadWorkflow({
      snapshots,
      reader,
      onProgress: () => {},
      onCheckpointUpdate: () => {},
    });

    assert.equal(injectedTimeout, true);
    assert.equal(reconcileCalled, true);
    assert.equal(result.ok, true);
    assert.equal(result.verified, true);
    assert.equal(result.checkpoint.state, "verified");
    assert.equal(result.verifyResponse?.verified, true);
  } finally {
    globalThis.fetch = originalFetch;
    h.cleanup();
  }
});

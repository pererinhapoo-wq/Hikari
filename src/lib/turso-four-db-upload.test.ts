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
  computeBatchPayloadSha256,
  computeCombinedFingerprint,
  decodeSqlValue,
  deriveGenerationSuffix,
  encodeSqlValue,
  stagingTableName,
  type FourDbLogicalName,
  type LocalDbSnapshot,
  type PrepareGenerationRequest,
  type PrepareGenerationResponse,
  type SchemaObjectEntry,
  type TursoUploadCheckpoint,
} from "./turso-four-db-upload";
import {
  runFourDbCleanupGeneration,
  runFourDbGenerationStatus,
  runFourDbPreflight,
  runFourDbPrepareGeneration,
  runFourDbPublishGeneration,
  runFourDbReconcileBatch,
  runFourDbRollbackGeneration,
  runFourDbSchemaCheck,
  runFourDbStageBatch,
  runFourDbVerification,
  runFourDbVerifyStaging,
  validateAllFourDbTargets,
  type TursoServerDependencies,
} from "./turso-four-db-upload.server";
import {
  runFourDbUploadWorkflow,
  type BatchReaderAdapter,
} from "./turso-four-db-upload-client";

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
    `CREATE TABLE "episode_sources" ("id" TEXT PRIMARY KEY, "episode_id" TEXT NOT NULL, "url" TEXT NOT NULL, FOREIGN KEY ("episode_id") REFERENCES "catalog_episode"("id"))`,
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

const EMPTY_COUNTS = {
  "hikari-catalog-principal": {
    catalog_anime: 0,
    anime_alias: 0,
    catalog_anime_id_alias: 0,
  },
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
  "hikari-episodes": {
    catalog_season: 0,
    catalog_episode: 0,
  },
  "hikari-public-read": {
    public_anime_projection: 0,
    public_anime_alias_projection: 0,
    public_episode_projection: 0,
  },
};

interface TestHarness {
  dir: string;
  dbPaths: Record<FourDbLogicalName, string>;
  deps: TursoServerDependencies;
  readSchema: (db: FourDbLogicalName) => Promise<SchemaObjectEntry[]>;
  buildSnapshots: (counts?: Partial<Record<FourDbLogicalName, Record<string, number>>>) => Promise<Record<FourDbLogicalName, LocalDbSnapshot>>;
  fingerprint: (snapshots: Record<FourDbLogicalName, LocalDbSnapshot>) => Promise<string>;
  seedInitialLiveData: () => Promise<void>;
  countRows: (db: FourDbLogicalName, table: string) => Promise<number>;
  cleanup: () => void;
}

async function createTestHarness(): Promise<TestHarness> {
  const dir = mkdtempSync(join(tmpdir(), "hikari-staging-upload-test-"));
  const dbPaths = {} as Record<FourDbLogicalName, string>;
  const env: Record<string, string> = {};

  const envMap: Record<FourDbLogicalName, [string, string]> = {
    "hikari-catalog-principal": ["TURSO_CATALOG_PRINCIPAL_2_DATABASE_URL", "TURSO_CATALOG_PRINCIPAL_2_AUTH_TOKEN"],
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

  const clientFactory = (_db: FourDbLogicalName, creds: { url: string }): Client =>
    createClient({ url: creds.url });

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

  const hashes: Record<FourDbLogicalName, string> = {
    "hikari-catalog-principal": "a".repeat(64),
    "hikari-entities": "b".repeat(64),
    "hikari-episodes": "c".repeat(64),
    "hikari-public-read": "d".repeat(64),
  };

  const buildSnapshots = async (
    counts: Partial<Record<FourDbLogicalName, Record<string, number>>> = {},
  ): Promise<Record<FourDbLogicalName, LocalDbSnapshot>> => {
    const out = {} as Record<FourDbLogicalName, LocalDbSnapshot>;
    for (const db of FOUR_DB_TARGET_NAMES) {
      const rowCounts: Record<string, number> = { ...EMPTY_COUNTS[db], ...(counts[db] ?? {}) };
      out[db] = {
        db,
        fileName: EXPECTED_FILE_NAMES[db],
        fileSizeBytes: 1024,
        sha256: hashes[db],
        integrityCheck: "ok",
        foreignKeyViolations: 0,
        schemaObjects: await readSchema(db),
        rowCounts,
        fts5RowCount: db === "hikari-catalog-principal" ? rowCounts.catalog_anime ?? 0 : undefined,
        fts5IntegrityCheck: db === "hikari-catalog-principal" ? "ok" : "not_applicable",
      };
    }
    return out;
  };

  const fingerprint = (snapshots: Record<FourDbLogicalName, LocalDbSnapshot>) =>
    computeCombinedFingerprint({
      "hikari-catalog-principal": snapshots["hikari-catalog-principal"].sha256,
      "hikari-entities": snapshots["hikari-entities"].sha256,
      "hikari-episodes": snapshots["hikari-episodes"].sha256,
      "hikari-public-read": snapshots["hikari-public-read"].sha256,
    });

  const seedInitialLiveData = async () => {
    const cat = createClient({ url: `file:${dbPaths["hikari-catalog-principal"]}` });
    await cat.execute(`INSERT INTO "catalog_anime" ("id", "title", "title_norm", "search_blob") VALUES ('live-1', 'Old Live Anime', 'old live anime', 'old live')`);
    await cat.execute(`INSERT INTO "anime_alias" ("anime_id", "alias_norm", "alias") VALUES ('live-1', 'legacy alias', 'Legacy Alias')`);
    cat.close();

    const ent = createClient({ url: `file:${dbPaths["hikari-entities"]}` });
    await ent.execute(`INSERT INTO "catalog_character" ("id", "name") VALUES ('char-live', 'Old Hero')`);
    ent.close();

    const ep = createClient({ url: `file:${dbPaths["hikari-episodes"]}` });
    await ep.execute(`INSERT INTO "catalog_season" ("animeId", "number", "title") VALUES ('live-1', 1, 'Live S1')`);
    await ep.execute(`INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title") VALUES ('ep-keep', 'live-1', 1, 1, 'Live Ep 1')`);
    await ep.execute(`INSERT INTO "episode_sources" ("id", "episode_id", "url") VALUES ('src-1', 'ep-keep', 'https://cdn.example/ep1.m3u8')`);
    ep.close();

    const pub = createClient({ url: `file:${dbPaths["hikari-public-read"]}` });
    await pub.execute(`INSERT INTO "public_anime_projection" ("anime_id", "title") VALUES ('live-1', 'Old Live Anime')`);
    pub.close();
  };

  const countRows = async (db: FourDbLogicalName, table: string): Promise<number> => {
    const client = createClient({ url: `file:${dbPaths[db]}` });
    try {
      const res = await client.execute(`SELECT COUNT(*) AS cnt FROM "${table}"`);
      return Number(res.rows[0]?.cnt ?? 0);
    } finally {
      client.close();
    }
  };

  return {
    dir,
    dbPaths,
    deps: { env, clientFactory, skipHostnameCheckForTests: true },
    readSchema,
    buildSnapshots,
    fingerprint,
    seedInitialLiveData,
    countRows,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

async function prepareAllFourDbs(
  request: Omit<PrepareGenerationRequest, "db">,
  deps: TursoServerDependencies,
): Promise<PrepareGenerationResponse> {
  const results: PrepareGenerationResponse["results"] = [];
  const blockers: string[] = [];
  for (const db of FOUR_DB_TARGET_NAMES) {
    const response = await runFourDbPrepareGeneration({ ...request, db }, deps);
    results.push(...response.results);
    blockers.push(...response.blockers);
  }
  return {
    ok: blockers.length === 0 && results.length === FOUR_DB_TARGET_NAMES.length && results.every((result) => result.ok),
    runId: request.runId,
    genSuffix: results[0]?.genSuffix ?? await deriveGenerationSuffix(request.runId),
    sourceFingerprintSha256: request.sourceFingerprintSha256,
    liveDataTouched: false,
    results,
    blockers,
  };
}

test("target validation enforces distinct Turso hostnames and rejects missing credentials", () => {
  const validEnv = {
    TURSO_CATALOG_PRINCIPAL_2_DATABASE_URL: "libsql://hikari-catalog-principal-2-org.aws-sa-east-1.turso.io",
    TURSO_CATALOG_PRINCIPAL_2_AUTH_TOKEN: "t1",
    TURSO_ENTITIES_DATABASE_URL: "libsql://hikari-entities-org.aws-sa-east-1.turso.io",
    TURSO_ENTITIES_AUTH_TOKEN: "t2",
    TURSO_EPISODES_DATABASE_URL: "libsql://hikari-episodes-org.aws-sa-east-1.turso.io",
    TURSO_EPISODES_AUTH_TOKEN: "t3",
    TURSO_PUBLIC_READ_DATABASE_URL: "libsql://hikari-public-read-org.aws-sa-east-1.turso.io",
    TURSO_PUBLIC_READ_AUTH_TOKEN: "t4",
  };
  assert.equal(validateAllFourDbTargets({ env: validEnv, skipHostnameCheckForTests: true }).ok, true);

  const swapped = {
    ...validEnv,
    TURSO_ENTITIES_DATABASE_URL: "libsql://hikari-public-read-org.aws-sa-east-1.turso.io",
  };
  assert.equal(validateAllFourDbTargets({ env: swapped, skipHostnameCheckForTests: true }).ok, false);

  const missing = { ...validEnv, TURSO_EPISODES_AUTH_TOKEN: "" };
  const res = validateAllFourDbTargets({ env: missing, skipHostnameCheckForTests: true });
  assert.equal(res.ok, false);
  assert.match(res.blockers.join(" "), /TURSO_EPISODES_AUTH_TOKEN/);
});

test("encodeSqlValue / decodeSqlValue round-trips binary Uint8Array and bigint losslessly", () => {
  const bytes = new Uint8Array([0, 1, 2, 127, 128, 255]);
  const decodedBytes = decodeSqlValue(encodeSqlValue(bytes));
  assert.ok(decodedBytes instanceof Uint8Array);
  assert.deepEqual(Array.from(decodedBytes), Array.from(bytes));

  const big = BigInt("900719925474099312345");
  assert.equal(decodeSqlValue(encodeSqlValue(big)), big);
  assert.equal(decodeSqlValue(encodeSqlValue(null)), null);
  assert.equal(decodeSqlValue(encodeSqlValue("hikari")), "hikari");
  assert.equal(decodeSqlValue(encodeSqlValue(42)), 42);
});

test("preflight reports real DB metadata and never exposes credentials or URLs", async () => {
  const h = await createTestHarness();
  try {
    const preflight = await runFourDbPreflight(h.deps);
    assert.equal(preflight.ok, true);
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

test("catalog show_in_recent is compatible when ALTER TABLE appends the column", () => {
  const base = `CREATE TABLE catalog_anime (
    "id" TEXT NOT NULL PRIMARY KEY,
    "title" TEXT NOT NULL,
    "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )`;
  const expected = base.replace(
    '"createdAt" TEXT NOT NULL',
    '"show_in_recent" INTEGER NOT NULL DEFAULT 1 CHECK ("show_in_recent" IN (0,1)), "createdAt" TEXT NOT NULL',
  );
  const actual = base.replace(
    '\n  )',
    ', "show_in_recent" INTEGER NOT NULL DEFAULT 1 CHECK ("show_in_recent" IN (0, 1))\n  )',
  );
  const diff = compareSchemaObjects(
    "hikari-catalog-principal",
    [{ type: "table", name: "catalog_anime", table: "catalog_anime", sql: expected }],
    [{ type: "table", name: "catalog_anime", table: "catalog_anime", sql: actual }],
  );
  assert.equal(diff.compatible, true);
});

test("catalog alias schema accepts only the three known stricter destination CHECK constraints", () => {
  const expected = `CREATE TABLE catalog_anime_id_alias (
    "old_id" TEXT NOT NULL PRIMARY KEY,
    "current_id" TEXT,
    "anilist_id" INTEGER,
    "mal_id" INTEGER,
    "kitsu_id" INTEGER,
    "title_norm" TEXT,
    "format" TEXT,
    "year" INTEGER,
    "is_dubbed" INTEGER NOT NULL DEFAULT 0,
    "episode_history" TEXT NOT NULL DEFAULT '[]',
    "archived_at" TEXT,
    "created_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    "updated_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )`;
  const actual = `CREATE TABLE "catalog_anime_id_alias" (
    "old_id" TEXT NOT NULL PRIMARY KEY CHECK (trim("old_id") <> ''),
    "current_id" TEXT CHECK ("current_id" IS NULL OR (trim("current_id") <> '' AND "current_id" <> "old_id")),
    "anilist_id" INTEGER,
    "mal_id" INTEGER,
    "kitsu_id" INTEGER,
    "title_norm" TEXT,
    "format" TEXT,
    "year" INTEGER,
    "is_dubbed" INTEGER NOT NULL DEFAULT 0 CHECK ("is_dubbed" IN (0, 1)),
    "episode_history" TEXT NOT NULL DEFAULT '[]',
    "archived_at" TEXT,
    "created_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    "updated_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  )`;
  const diff = compareSchemaObjects(
    "hikari-catalog-principal",
    [{ type: "table", name: "catalog_anime_id_alias", table: "catalog_anime_id_alias", sql: expected }],
    [{ type: "table", name: "catalog_anime_id_alias", table: "catalog_anime_id_alias", sql: actual }],
  );
  assert.equal(diff.compatible, true);

  const stricterUnexpected = actual.replace(
    'CHECK ("is_dubbed" IN (0, 1))',
    'CHECK ("is_dubbed" IN (0, 1)) CHECK ("year" > 1900)',
  );
  const unsafe = compareSchemaObjects(
    "hikari-catalog-principal",
    [{ type: "table", name: "catalog_anime_id_alias", table: "catalog_anime_id_alias", sql: expected }],
    [{ type: "table", name: "catalog_anime_id_alias", table: "catalog_anime_id_alias", sql: stricterUnexpected }],
  );
  assert.equal(unsafe.compatible, false);
});

test("schema check ignores internal staging/control tables and fails closed on missing triggers", async () => {
  const h = await createTestHarness();
  try {
    const snapshots = await h.buildSnapshots();
    assert.equal((await runFourDbSchemaCheck({ snapshots }, h.deps)).ok, true);

    const artifactSnapshots = {
      "hikari-catalog-principal": { ...snapshots["hikari-catalog-principal"], fileName: "staging-catalog.sqlite" },
      "hikari-entities": { ...snapshots["hikari-entities"], fileName: "staging-entities.sqlite" },
      "hikari-episodes": { ...snapshots["hikari-episodes"], fileName: "staging-episodes.sqlite" },
      "hikari-public-read": { ...snapshots["hikari-public-read"], fileName: "staging-public-read.sqlite" },
    };
    assert.equal((await runFourDbSchemaCheck({ snapshots: artifactSnapshots }, h.deps)).ok, true);

    const wrongSlotSnapshots = {
      ...artifactSnapshots,
      "hikari-catalog-principal": { ...artifactSnapshots["hikari-catalog-principal"], fileName: "staging-entities.sqlite" },
    };
    const wrongSlotRes = await runFourDbSchemaCheck({ snapshots: wrongSlotSnapshots }, h.deps);
    assert.equal(wrongSlotRes.ok, false);
    assert.ok(wrongSlotRes.blockers.some((b) => b.includes("staging-entities.sqlite")));

    const diffWithInternal = compareSchemaObjects(
      "hikari-catalog-principal",
      snapshots["hikari-catalog-principal"].schemaObjects,
      [
        ...snapshots["hikari-catalog-principal"].schemaObjects,
        { type: "table", name: "_hikari_import_runs", table: "_hikari_import_runs", sql: "CREATE TABLE _hikari_import_runs (run_id TEXT)" },
        { type: "table", name: "_hks_0123456789ab_catalog_anime", table: "_hks_0123456789ab_catalog_anime", sql: "CREATE TABLE _hks_0123456789ab_catalog_anime (id TEXT)" },
        { type: "table", name: "_hkb_0123456789ab_catalog_anime", table: "_hkb_0123456789ab_catalog_anime", sql: "CREATE TABLE _hkb_0123456789ab_catalog_anime (id TEXT)" },
      ],
    );
    assert.equal(diffWithInternal.compatible, true);
    const expectedIndexSql = 'CREATE INDEX "catalog_anime_active_idx" ON "catalog_anime" ("title_norm")';
    const actualIndexSql = 'CREATE INDEX "catalog_anime_active_idx" ON "catalog_anime" ("title")';
    const sqlDiff = compareSchemaObjects(
      "hikari-catalog-principal",
      [{ type: "index", name: "catalog_anime_active_idx", table: "catalog_anime", sql: expectedIndexSql }],
      [{ type: "index", name: "catalog_anime_active_idx", table: "catalog_anime", sql: actualIndexSql }],
    );
    assert.equal(sqlDiff.changedDetails?.[0]?.expectedSql, expectedIndexSql);
    assert.equal(sqlDiff.changedDetails?.[0]?.actualSql, actualIndexSql);
    assert.match(sqlDiff.changedDetails?.[0]?.comparisonText ?? "", /ESPERADO NO SQLITE/);
    assert.match(sqlDiff.changedDetails?.[0]?.comparisonText ?? "", /ENCONTRADO NO TURSO/);
    assert.match(sqlDiff.changedDetails?.[0]?.comparisonText ?? "", /title_norm/);
    assert.match(sqlDiff.changedDetails?.[0]?.comparisonText ?? "", /\("title"\)/);

    const cat = createClient({ url: `file:${h.dbPaths["hikari-catalog-principal"]}` });
    await cat.execute(`DROP TRIGGER "anime_alias_fts_ad"`);
    cat.close();

    const failCheck = await runFourDbSchemaCheck({ snapshots }, h.deps);
    assert.equal(failCheck.ok, false);
    const catDiff = failCheck.results.find((r) => r.db === "hikari-catalog-principal")!;
    assert.ok(catDiff.missing.includes("trigger anime_alias_fts_ad"));
  } finally {
    h.cleanup();
  }
});

test("staging isolation, idempotent replay, hash mismatch conflict, and intact live production rows", async () => {
  const h = await createTestHarness();
  try {
    await h.seedInitialLiveData();
    const runId = "run_staging_iso_01";
    const snapshots = await h.buildSnapshots({
      "hikari-catalog-principal": { catalog_anime: 2 },
    });
    const fp = await h.fingerprint(snapshots);

    const prep = await prepareAllFourDbs(
      { confirmationToken: FOUR_DB_CONFIRMATION_TOKEN, runId, sourceFingerprintSha256: fp, snapshots },
      h.deps,
    );
    assert.equal(prep.ok, true);
    assert.equal(prep.liveDataTouched, false);

    // Live data MUST remain untouched
    assert.equal(await h.countRows("hikari-catalog-principal", "catalog_anime"), 1);

    const animeRows = [
      ["kitsu-1", "Frieren", "Sousou no Frieren", "frieren", "frieren", encodeSqlValue(new Uint8Array([9, 8, 7]))],
      ["kitsu-2", "Bebop", "Cowboy Bebop", "bebop", "bebop", null],
    ];
    const sha = await computeBatchPayloadSha256({
      db: "hikari-catalog-principal",
      table: "catalog_anime",
      batchIndex: 0,
      columns: ["id", "title", "titleRomaji", "title_norm", "search_blob", "raw_blob"],
      rows: animeRows,
    });

    const batchReq = {
      runId,
      db: "hikari-catalog-principal" as const,
      table: "catalog_anime",
      batchIndex: 0,
      payloadSha256: sha,
      columns: ["id", "title", "titleRomaji", "title_norm", "search_blob", "raw_blob"],
      rows: animeRows,
    };

    const first = await runFourDbStageBatch(batchReq, h.deps);
    assert.equal(first.ok, true);
    assert.equal(first.insertedRows, 2);
    assert.equal(first.alreadyCommitted, false);

    // Idempotent replay with exact same payload -> OK, zero duplicate inserts
    const replay = await runFourDbStageBatch(batchReq, h.deps);
    assert.equal(replay.ok, true);
    assert.equal(replay.alreadyCommitted, true);
    assert.equal(replay.insertedRows, 0);

    // Replaying same batchIndex with divergent rows -> 409 conflict (permanent)
    const tampered = await runFourDbStageBatch(
      {
        ...batchReq,
        payloadSha256: undefined,
        rows: [["kitsu-1", "TAMPERED", "X", "x", "x", null]],
      },
      h.deps,
    );
    assert.equal(tampered.ok, false);
    assert.equal(tampered.classification, "permanent");
    assert.match(tampered.error ?? "", /idempotência/i);

    // Reconcile confirms committed with BLOB normalization
    const rec = await runFourDbReconcileBatch(batchReq, h.deps);
    assert.equal(rec.status, "committed");
    assert.equal(rec.payloadSha256Match, true);

    // Bad batch rollback inside staging leaves live DB untouched
    const badBatch = await runFourDbStageBatch(
      {
        runId,
        db: "hikari-catalog-principal",
        table: "catalog_anime",
        batchIndex: 1,
        columns: ["id", "title"],
        rows: [
          ["kitsu-999", "Should Roll Back"],
          ["kitsu-1", "Duplicate PK"],
        ],
      },
      h.deps,
    );
    assert.equal(badBatch.ok, false);
    const stageTbl = stagingTableName(await deriveGenerationSuffix(runId), "catalog_anime");
    assert.equal(await h.countRows("hikari-catalog-principal", stageTbl), 2);
    assert.equal(await h.countRows("hikari-catalog-principal", "catalog_anime"), 1);
  } finally {
    h.cleanup();
  }
});

test("verify-staging blocks publication on cross-DB orphans and orphaned live episode_sources", async () => {
  const h = await createTestHarness();
  try {
    await h.seedInitialLiveData(); // has live episode_sources referencing 'ep-keep'
    const runId = "run_orphan_gate_01";
    const snapshots = await h.buildSnapshots({
      "hikari-catalog-principal": { catalog_anime: 1 },
      "hikari-entities": { anime_character: 1, catalog_character: 1 },
      "hikari-episodes": { catalog_season: 1, catalog_episode: 1 },
      "hikari-public-read": { public_anime_projection: 1, public_episode_projection: 1 },
    });
    const fp = await h.fingerprint(snapshots);
    assert.equal(
      (await prepareAllFourDbs(
        { confirmationToken: FOUR_DB_CONFIRMATION_TOKEN, runId, sourceFingerprintSha256: fp, snapshots },
        h.deps,
      )).ok,
      true,
    );

    await runFourDbStageBatch(
      { runId, db: "hikari-catalog-principal", table: "catalog_anime", batchIndex: 0, columns: ["id", "title"], rows: [["new-1", "New"]] },
      h.deps,
    );
    await runFourDbStageBatch(
      { runId, db: "hikari-entities", table: "catalog_character", batchIndex: 0, columns: ["id", "name"], rows: [["c-1", "Hero"]] },
      h.deps,
    );
    await runFourDbStageBatch(
      { runId, db: "hikari-entities", table: "anime_character", batchIndex: 0, columns: ["animeId", "characterId"], rows: [["missing-anime", "c-1"]] },
      h.deps,
    );
    await runFourDbStageBatch(
      { runId, db: "hikari-episodes", table: "catalog_season", batchIndex: 0, columns: ["animeId", "number", "title"], rows: [["new-1", 1, "S1"]] },
      h.deps,
    );
    // Notice 'ep-new' drops 'ep-keep', which live episode_sources still references!
    await runFourDbStageBatch(
      { runId, db: "hikari-episodes", table: "catalog_episode", batchIndex: 0, columns: ["id", "animeId", "seasonNumber", "number", "title"], rows: [["ep-new", "new-1", 1, 1, "Ep 1"]] },
      h.deps,
    );
    await runFourDbStageBatch(
      { runId, db: "hikari-public-read", table: "public_anime_projection", batchIndex: 0, columns: ["anime_id", "title"], rows: [["new-1", "New"]] },
      h.deps,
    );
    await runFourDbStageBatch(
      { runId, db: "hikari-public-read", table: "public_episode_projection", batchIndex: 0, columns: ["episode_id", "anime_id"], rows: [["ep-ghost", "new-1"]] },
      h.deps,
    );

    const vs = await runFourDbVerifyStaging(
      {
        runId,
        sourceFingerprintSha256: fp,
        expectedCounts: {
          "hikari-catalog-principal": snapshots["hikari-catalog-principal"].rowCounts,
          "hikari-entities": snapshots["hikari-entities"].rowCounts,
          "hikari-episodes": snapshots["hikari-episodes"].rowCounts,
          "hikari-public-read": snapshots["hikari-public-read"].rowCounts,
        },
      },
      h.deps,
    );
    assert.equal(vs.ok, false);
    assert.equal(vs.crossDbIntegrity.orphanEntityAnimeIds, 1);
    assert.equal(vs.crossDbIntegrity.orphanPublicEpisodeIds, 1);
    assert.equal(vs.crossDbIntegrity.orphanLiveEpisodeSources, 1);

    // Production rows must remain 100% intact
    assert.equal(await h.countRows("hikari-catalog-principal", "catalog_anime"), 1);
    assert.equal(await h.countRows("hikari-episodes", "episode_sources"), 1);
  } finally {
    h.cleanup();
  }
});

test("remaining-three publish never opens hikari-catalog-principal", async () => {
  const h = await createTestHarness();
  try {
    await h.seedInitialLiveData();
    const runId = "run_partial_publish_01";
    const snapshots = await h.buildSnapshots({
      "hikari-catalog-principal": { catalog_anime: 1 },
      "hikari-entities": { catalog_character: 1, anime_character: 1 },
      "hikari-episodes": { catalog_season: 1, catalog_episode: 1 },
      "hikari-public-read": { public_anime_projection: 1, public_episode_projection: 1 },
    });
    const fp = await h.fingerprint(snapshots);
    assert.equal((await prepareAllFourDbs({
      confirmationToken: FOUR_DB_CONFIRMATION_TOKEN,
      runId,
      sourceFingerprintSha256: fp,
      snapshots,
    }, h.deps)).ok, true);

    const staged = [
      { db: "hikari-catalog-principal", table: "catalog_anime", columns: ["id", "title", "title_norm", "search_blob"], rows: [["live-1", "New Anime", "new anime", "new"]] },
      { db: "hikari-entities", table: "catalog_character", columns: ["id", "name"], rows: [["c-new", "New Character"]] },
      { db: "hikari-entities", table: "anime_character", columns: ["animeId", "characterId"], rows: [["live-1", "c-new"]] },
      { db: "hikari-episodes", table: "catalog_season", columns: ["animeId", "number", "title"], rows: [["live-1", 1, "S1"]] },
      { db: "hikari-episodes", table: "catalog_episode", columns: ["id", "animeId", "seasonNumber", "number", "title"], rows: [["ep-keep", "live-1", 1, 1, "Episode 1"]] },
      { db: "hikari-public-read", table: "public_anime_projection", columns: ["anime_id", "title"], rows: [["live-1", "New Anime"]] },
      { db: "hikari-public-read", table: "public_episode_projection", columns: ["episode_id", "anime_id"], rows: [["ep-keep", "live-1"]] },
    ] as const;
    for (const item of staged) {
      await runFourDbStageBatch({
        runId,
        db: item.db,
        table: item.table,
        batchIndex: 0,
        columns: [...item.columns],
        rows: item.rows.map((row) => [...row]),
      }, h.deps);
    }

    const expectedCounts = {
      "hikari-catalog-principal": snapshots["hikari-catalog-principal"].rowCounts,
      "hikari-entities": snapshots["hikari-entities"].rowCounts,
      "hikari-episodes": snapshots["hikari-episodes"].rowCounts,
      "hikari-public-read": snapshots["hikari-public-read"].rowCounts,
    };
    const verified = await runFourDbVerifyStaging({
      runId,
      sourceFingerprintSha256: fp,
      expectedCounts,
    }, h.deps);
    assert.equal(verified.ok, true, verified.blockers.join(" | "));

    const baseFactory = h.deps.clientFactory!;
    let catalogOpened = false;
    const scopedDeps: TursoServerDependencies = {
      ...h.deps,
      clientFactory: (db, creds) => {
        if (db === "hikari-catalog-principal") {
          catalogOpened = true;
          throw new Error("catalog principal must not be opened in remaining-three mode");
        }
        return baseFactory(db, creds);
      },
    };
    const published = await runFourDbPublishGeneration({
      confirmationToken: "HIKARI_REMAINING_THREE_DBS",
      runId,
      sourceFingerprintSha256: fp,
      publishOnlyRemaining: true,
      expectedCounts,
    }, scopedDeps);

    assert.equal(published.ok, true, published.blockers.join(" | "));
    assert.equal(published.published, true);
    assert.deepEqual(published.publishedDbs, [
      "hikari-entities",
      "hikari-episodes",
      "hikari-public-read",
    ]);
    assert.equal(catalogOpened, false);
    assert.equal(await h.countRows("hikari-catalog-principal", "catalog_anime"), 1);
    assert.equal(await h.countRows("hikari-entities", "catalog_character"), 1);
    assert.equal(await h.countRows("hikari-episodes", "catalog_episode"), 1);
    assert.equal(await h.countRows("hikari-public-read", "public_episode_projection"), 1);
  } finally {
    h.cleanup();
  }
});

test("full generation publish preserves episode_sources, rebuilds FTS5, supports rollback and cleanup", async () => {
  const h = await createTestHarness();
  try {
    await h.seedInitialLiveData();
    const runId = "run_full_publish_01";
    const snapshots = await h.buildSnapshots({
      "hikari-catalog-principal": { catalog_anime: 2, anime_alias: 1, catalog_anime_id_alias: 1 },
      "hikari-entities": { catalog_character: 1, anime_character: 1 },
      "hikari-episodes": { catalog_season: 1, catalog_episode: 1 },
      "hikari-public-read": {
        public_anime_projection: 2,
        public_anime_alias_projection: 1,
        public_episode_projection: 1,
      },
    });
    const fp = await h.fingerprint(snapshots);

    assert.equal(
      (await prepareAllFourDbs(
        { confirmationToken: FOUR_DB_CONFIRMATION_TOKEN, runId, sourceFingerprintSha256: fp, snapshots },
        h.deps,
      )).ok,
      true,
    );

    await runFourDbStageBatch(
      {
        runId,
        db: "hikari-catalog-principal",
        table: "catalog_anime",
        batchIndex: 0,
        columns: ["id", "title", "title_norm", "search_blob"],
        rows: [
          ["live-1", "Frieren Remastered", "frieren remastered", "frieren"],
          ["kitsu-2", "Dandadan", "dandadan", "dandadan"],
        ],
      },
      h.deps,
    );
    await runFourDbStageBatch(
      {
        runId,
        db: "hikari-catalog-principal",
        table: "anime_alias",
        batchIndex: 0,
        columns: ["anime_id", "alias_norm", "alias"],
        rows: [["live-1", "beyond journeys end", "Beyond Journey's End"]],
      },
      h.deps,
    );
    await runFourDbStageBatch(
      {
        runId,
        db: "hikari-catalog-principal",
        table: "catalog_anime_id_alias",
        batchIndex: 0,
        columns: ["old_id", "current_id"],
        rows: [["1", "live-1"]],
      },
      h.deps,
    );
    await runFourDbStageBatch(
      { runId, db: "hikari-entities", table: "catalog_character", batchIndex: 0, columns: ["id", "name"], rows: [["c-10", "Frieren"]] },
      h.deps,
    );
    await runFourDbStageBatch(
      { runId, db: "hikari-entities", table: "anime_character", batchIndex: 0, columns: ["animeId", "characterId"], rows: [["live-1", "c-10"]] },
      h.deps,
    );
    await runFourDbStageBatch(
      { runId, db: "hikari-episodes", table: "catalog_season", batchIndex: 0, columns: ["animeId", "number", "title"], rows: [["live-1", 1, "S1"]] },
      h.deps,
    );
    // Keeps 'ep-keep' so live episode_sources stays valid
    await runFourDbStageBatch(
      { runId, db: "hikari-episodes", table: "catalog_episode", batchIndex: 0, columns: ["id", "animeId", "seasonNumber", "number", "title"], rows: [["ep-keep", "live-1", 1, 1, "Updated Ep 1"]] },
      h.deps,
    );
    await runFourDbStageBatch(
      {
        runId,
        db: "hikari-public-read",
        table: "public_anime_projection",
        batchIndex: 0,
        columns: ["anime_id", "title"],
        rows: [
          ["live-1", "Frieren Remastered"],
          ["kitsu-2", "Dandadan"],
        ],
      },
      h.deps,
    );
    await runFourDbStageBatch(
      { runId, db: "hikari-public-read", table: "public_anime_alias_projection", batchIndex: 0, columns: ["old_id", "anime_id"], rows: [["1", "live-1"]] },
      h.deps,
    );
    await runFourDbStageBatch(
      { runId, db: "hikari-public-read", table: "public_episode_projection", batchIndex: 0, columns: ["episode_id", "anime_id"], rows: [["ep-keep", "live-1"]] },
      h.deps,
    );

    const expectedCounts = {
      "hikari-catalog-principal": snapshots["hikari-catalog-principal"].rowCounts,
      "hikari-entities": snapshots["hikari-entities"].rowCounts,
      "hikari-episodes": snapshots["hikari-episodes"].rowCounts,
      "hikari-public-read": snapshots["hikari-public-read"].rowCounts,
    };

    const pub = await runFourDbPublishGeneration(
      { confirmationToken: FOUR_DB_CONFIRMATION_TOKEN, runId, sourceFingerprintSha256: fp, expectedCounts },
      h.deps,
    );
    assert.equal(pub.ok, true);
    assert.equal(pub.published, true);
    assert.deepEqual(pub.publishedDbs, [
      "hikari-catalog-principal",
      "hikari-entities",
      "hikari-episodes",
      "hikari-public-read",
    ]);

    // Playback sources, control tables, FTS5 search all preserved & accurate
    assert.equal(await h.countRows("hikari-episodes", "episode_sources"), 1);
    assert.equal(await h.countRows("hikari-catalog-principal", "_turso_migrations"), 1);
    assert.equal(await h.countRows("hikari-catalog-principal", "turso_sync_state"), 1);

    const cat = createClient({ url: `file:${h.dbPaths["hikari-catalog-principal"]}` });
    const ftsHit = await cat.execute(`SELECT "anime_id" FROM "catalog_anime_fts" WHERE "catalog_anime_fts" MATCH 'beyond'`);
    assert.equal(ftsHit.rows.length, 1);
    assert.equal(String(ftsHit.rows[0]?.anime_id), "live-1");
    cat.close();

    const verified = await runFourDbVerification(
      { runId, expectedCounts, expectedFts5Count: 2 },
      h.deps,
    );
    assert.equal(verified.verified, true);

    // Explicit rollback restores the EXACT previous live generation + FTS5 + episode_sources
    const rb = await runFourDbRollbackGeneration(
      { confirmationToken: FOUR_DB_CONFIRMATION_TOKEN, runId },
      h.deps,
    );
    assert.equal(rb.ok, true);
    assert.equal(await h.countRows("hikari-catalog-principal", "catalog_anime"), 1);
    assert.equal(await h.countRows("hikari-episodes", "episode_sources"), 1);
    assert.equal(await h.countRows("hikari-entities", "catalog_character"), 1);
    const catAfter = createClient({ url: `file:${h.dbPaths["hikari-catalog-principal"]}` });
    const oldTitle = await catAfter.execute(`SELECT "title" FROM "catalog_anime" WHERE "id" = 'live-1'`);
    assert.equal(String(oldTitle.rows[0]?.title), "Old Live Anime");
    const oldFts = await catAfter.execute(`SELECT "anime_id" FROM "catalog_anime_fts" WHERE "catalog_anime_fts" MATCH 'legacy'`);
    assert.equal(oldFts.rows.length, 1);
    catAfter.close();

    // Cleanup drops staging + backup tables cleanly
    const clean = await runFourDbCleanupGeneration({ runId, includeBackups: true }, h.deps);
    assert.equal(clean.ok, true);
    assert.ok(clean.droppedTablesByDb["hikari-catalog-principal"].length > 0);
  } finally {
    h.cleanup();
  }
});

test("automatic reverse rollback triggers when publishing hikari-public-read fails", async () => {
  const h = await createTestHarness();
  try {
    await h.seedInitialLiveData();
    const runId = "run_auto_rollback_01";
    const snapshots = await h.buildSnapshots({
      "hikari-catalog-principal": { catalog_anime: 1 },
      "hikari-entities": { catalog_character: 1 },
      "hikari-episodes": { catalog_season: 1, catalog_episode: 1 },
      "hikari-public-read": { public_anime_projection: 1, public_episode_projection: 1 },
    });
    const fp = await h.fingerprint(snapshots);

    await prepareAllFourDbs(
      { confirmationToken: FOUR_DB_CONFIRMATION_TOKEN, runId, sourceFingerprintSha256: fp, snapshots },
      h.deps,
    );
    await runFourDbStageBatch(
      { runId, db: "hikari-catalog-principal", table: "catalog_anime", batchIndex: 0, columns: ["id", "title"], rows: [["live-1", "Should Be Rolled Back"]] },
      h.deps,
    );
    await runFourDbStageBatch(
      { runId, db: "hikari-entities", table: "catalog_character", batchIndex: 0, columns: ["id", "name"], rows: [["c-new", "New Char"]] },
      h.deps,
    );
    await runFourDbStageBatch(
      { runId, db: "hikari-episodes", table: "catalog_season", batchIndex: 0, columns: ["animeId", "number", "title"], rows: [["live-1", 1, "S1"]] },
      h.deps,
    );
    await runFourDbStageBatch(
      { runId, db: "hikari-episodes", table: "catalog_episode", batchIndex: 0, columns: ["id", "animeId", "seasonNumber", "number", "title"], rows: [["ep-keep", "live-1", 1, 1, "Ep New"]] },
      h.deps,
    );
    await runFourDbStageBatch(
      { runId, db: "hikari-public-read", table: "public_anime_projection", batchIndex: 0, columns: ["anime_id", "title"], rows: [["live-1", "New Pub"]] },
      h.deps,
    );
    await runFourDbStageBatch(
      { runId, db: "hikari-public-read", table: "public_episode_projection", batchIndex: 0, columns: ["episode_id", "anime_id"], rows: [["ep-keep", "live-1"]] },
      h.deps,
    );

    // Inject a failure on hikari-public-read's publish transaction!
    let publicReadTransactionCalls = 0;
    let failedOnce = false;
    const baseFactory = h.deps.clientFactory!;
    const flakyDeps: TursoServerDependencies = {
      ...h.deps,
      clientFactory: (db, creds) => {
        const real = baseFactory(db, creds);
        if (db !== "hikari-public-read") return real;
        return new Proxy(real, {
          get(target, prop) {
            if (prop === "transaction") {
              return async (mode?: "write" | "read" | "deferred") => {
                publicReadTransactionCalls += 1;
                // The first transaction creates the pre-publish backup in Phase A.
                // Fail the second transaction, which is the actual live cutover in Phase B.
                if (publicReadTransactionCalls === 2 && !failedOnce) {
                  failedOnce = true;
                  throw new Error("Simulated Turso outage during hikari-public-read cutover");
                }
                return target.transaction(mode);
              };
            }
            const value = Reflect.get(target, prop, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      },
    };

    const pub = await runFourDbPublishGeneration(
      {
        confirmationToken: FOUR_DB_CONFIRMATION_TOKEN,
        runId,
        sourceFingerprintSha256: fp,
        expectedCounts: {
          "hikari-catalog-principal": snapshots["hikari-catalog-principal"].rowCounts,
          "hikari-entities": snapshots["hikari-entities"].rowCounts,
          "hikari-episodes": snapshots["hikari-episodes"].rowCounts,
          "hikari-public-read": snapshots["hikari-public-read"].rowCounts,
        },
      },
      flakyDeps,
    );

    assert.equal(failedOnce, true, `Expected injected outage on public-read. Blockers: ${pub.blockers.join(" | ")}`);
    assert.equal(pub.ok, false);
    assert.equal(pub.published, false);
    assert.equal(pub.rolledBack, true, `Expected automatic rollback. Blockers: ${pub.blockers.join(" | ")}`);
    assert.deepEqual(pub.rolledBackDbs, [
      "hikari-episodes",
      "hikari-entities",
      "hikari-catalog-principal",
    ]);

    // Confirm catalog was restored back to the exact previous title!
    const cat = createClient({ url: `file:${h.dbPaths["hikari-catalog-principal"]}` });
    const titleRes = await cat.execute(`SELECT "title" FROM "catalog_anime" WHERE "id" = 'live-1'`);
    assert.equal(String(titleRes.rows[0]?.title), "Old Live Anime");
    cat.close();

    // Confirm episode_sources survived untouched
    assert.equal(await h.countRows("hikari-episodes", "episode_sources"), 1);
  } finally {
    h.cleanup();
  }
});

test("client workflow reconciles remote receipts on resume, handles 504 timeout, publishes and verifies", async () => {
  const h = await createTestHarness();
  const originalFetch = globalThis.fetch;
  let injectedTimeout = false;
  let reconcileCalled = false;
  let statusCalled = false;

  try {
    const snapshots = await h.buildSnapshots({
      "hikari-catalog-principal": { catalog_anime: 2 },
      "hikari-entities": { catalog_character: 1 },
      "hikari-episodes": { catalog_season: 1, catalog_episode: 1 },
      "hikari-public-read": { public_anime_projection: 1, public_episode_projection: 1 },
    });
    const fp = await h.fingerprint(snapshots);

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

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;

      if (url.endsWith("/schema-check")) {
        const res = await runFourDbSchemaCheck(body, h.deps);
        return Response.json(res, { status: res.ok ? 200 : 409 });
      }
      if (url.endsWith("/prepare")) {
        const res = await runFourDbPrepareGeneration(body, h.deps);
        return Response.json(res, { status: res.ok ? 200 : 409 });
      }
      if (url.endsWith("/status")) {
        statusCalled = true;
        const res = await runFourDbGenerationStatus(body, h.deps);
        return Response.json(res, { status: 200 });
      }
      if (url.endsWith("/batch")) {
        const res = await runFourDbStageBatch(body, h.deps);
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
      if (url.endsWith("/verify-staging")) {
        const res = await runFourDbVerifyStaging(body, h.deps);
        return Response.json(res, { status: res.ok ? 200 : 409 });
      }
      if (url.endsWith("/publish")) {
        const res = await runFourDbPublishGeneration(body, h.deps);
        return Response.json(res, { status: res.ok ? 200 : 409 });
      }
      if (url.endsWith("/verify")) {
        const res = await runFourDbVerification(body, h.deps);
        return Response.json(res, { status: res.verified ? 200 : 409 });
      }
      if (url.endsWith("/cleanup")) {
        const res = await runFourDbCleanupGeneration(body, h.deps);
        return Response.json(res, { status: 200 });
      }
      return Response.json({ ok: false, error: `Unknown endpoint ${url}` }, { status: 404 });
    }) as typeof fetch;

    // Pass a stale resume checkpoint claiming catalog_anime is already done — server status must correct it!
    const staleResumeCheckpoint: TursoUploadCheckpoint = {
      version: 2,
      mode: "generation_staging",
      runId: "run_client_resume_01",
      genSuffix: await deriveGenerationSuffix("run_client_resume_01"),
      sourceFingerprintSha256: fp,
      fileHashes: {
        "hikari-catalog-principal": snapshots["hikari-catalog-principal"].sha256,
        "hikari-entities": snapshots["hikari-entities"].sha256,
        "hikari-episodes": snapshots["hikari-episodes"].sha256,
        "hikari-public-read": snapshots["hikari-public-read"].sha256,
      },
      fileSizes: {
        "hikari-catalog-principal": 1024,
        "hikari-entities": 1024,
        "hikari-episodes": 1024,
        "hikari-public-read": 1024,
      },
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      state: "paused_error",
      preparedDbs: [],
      completedTables: ["hikari-catalog-principal:catalog_anime"],
      lastConfirmedBatchByTable: { "hikari-catalog-principal:catalog_anime": 0 },
      confirmedRowsByTable: { "hikari-catalog-principal:catalog_anime": 2 },
      stagingVerified: false,
      publishedDbs: [],
      fts5Rebuilt: false,
      verified: false,
      pendingBatch: null,
      lastError: null,
    };

    const result = await runFourDbUploadWorkflow({
      snapshots,
      reader,
      resumeCheckpoint: staleResumeCheckpoint,
      onProgress: () => {},
      onCheckpointUpdate: () => {},
    });

    assert.equal(statusCalled, true);
    assert.equal(injectedTimeout, true);
    assert.equal(reconcileCalled, true);
    assert.equal(result.ok, true);
    assert.equal(result.verified, true);
    assert.equal(result.checkpoint.state, "verified");
    assert.equal(result.verifyResponse?.verified, true);
    assert.equal(await h.countRows("hikari-catalog-principal", "catalog_anime"), 2);
  } finally {
    globalThis.fetch = originalFetch;
    h.cleanup();
  }
});

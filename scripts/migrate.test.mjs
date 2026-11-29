import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  getDatabaseHash,
  parseMigrateArgs,
  runMigrations,
} from "./migrate.mjs";

function noopLogger() {
  return {
    log: () => {},
    error: () => {},
  };
}

function makeTempMigrations(files) {
  const dir = mkdtempSync(join(tmpdir(), "hikari-migrate-test-"));
  for (const [name, sql] of Object.entries(files)) {
    writeFileSync(join(dir, name), sql, "utf8");
  }
  return dir;
}

test("parseMigrateArgs parses apply, check, and status modes", () => {
  assert.deepEqual(parseMigrateArgs([]), { mode: "apply" });
  assert.deepEqual(parseMigrateArgs(["--check"]), { mode: "check" });
  assert.deepEqual(parseMigrateArgs(["--status"]), { mode: "status" });
  assert.throws(() => parseMigrateArgs(["--unknown"]), /Unknown argument/);
});

test("getDatabaseHash never exposes the raw connection string", () => {
  const secretUrl = "postgres://user:supersecret@ep-cool-sky.neon.tech/hikari";
  const hash = getDatabaseHash(secretUrl);
  assert.equal(hash.length, 12);
  assert.ok(!hash.includes("supersecret"));
  assert.ok(!hash.includes("neon.tech"));
  assert.equal(getDatabaseHash(""), "DATABASE_URL_NOT_SET");
});

test("runMigrations fails explicitly when DATABASE_URL is missing", async () => {
  const dir = makeTempMigrations({ "0001_init.sql": "SELECT 1;" });
  await assert.rejects(
    runMigrations({
      databaseUrl: "",
      migrationsDir: dir,
      mode: "apply",
      logger: noopLogger(),
    }),
    /DATABASE_URL is required/,
  );
  await assert.rejects(
    runMigrations({
      databaseUrl: undefined,
      migrationsDir: dir,
      mode: "check",
      logger: noopLogger(),
    }),
    /DATABASE_URL is required/,
  );
});

test("runMigrations propagates database quota error (53000) without masking it", async () => {
  const dir = makeTempMigrations({ "0001_init.sql": "SELECT 1;" });
  const quotaErr = Object.assign(
    new Error("Your account or project has exceeded the quota. Upgrade your plan to increase limits."),
    { code: "53000" },
  );

  await assert.rejects(
    runMigrations({
      databaseUrl: "postgres://user:pass@host/db",
      migrationsDir: dir,
      mode: "apply",
      logger: noopLogger(),
      createPool: () => ({
        connect: async () => {
          throw quotaErr;
        },
        end: async () => {},
      }),
    }),
    (err) => err.code === "53000",
  );
});

test("check mode rejects when pending migrations exist and succeeds when up to date", async () => {
  const dir = makeTempMigrations({
    "0001_init.sql": "CREATE TABLE t1 (id int);",
    "0002_next.sql": "CREATE TABLE t2 (id int);",
  });

  const makeMockPool = (appliedNames) => {
    const queries = [];
    return {
      queries,
      createPool: () => ({
        connect: async () => ({
          query: async (sql) => {
            queries.push(sql);
            if (sql.includes("to_regclass")) {
              return { rows: [{ table_name: "_migrations" }] };
            }
            if (sql.includes("SELECT name FROM _migrations")) {
              return { rows: appliedNames.map((name) => ({ name })) };
            }
            return { rows: [] };
          },
          release: () => {},
        }),
        end: async () => {},
      }),
    };
  };

  const pendingMock = makeMockPool(["0001_init.sql"]);
  await assert.rejects(
    runMigrations({
      databaseUrl: "postgres://user:pass@host/db",
      migrationsDir: dir,
      mode: "check",
      createPool: pendingMock.createPool,
      logger: noopLogger(),
    }),
    /1 pending migration\(s\) \(0002_next\.sql\)/,
  );

  const syncedMock = makeMockPool(["0001_init.sql", "0002_next.sql"]);
  const res = await runMigrations({
    databaseUrl: "postgres://user:pass@host/db",
    migrationsDir: dir,
    mode: "check",
    createPool: syncedMock.createPool,
    logger: noopLogger(),
  });
  assert.deepEqual(res.pending, []);
  assert.equal(res.appliedCount, 0);
  // Check mode must not issue DDL/INSERT writes
  assert.ok(!syncedMock.queries.some((q) => q.includes("CREATE TABLE")));
});

test("apply mode preserves existing _migrations and applies only pending migrations atomically", async () => {
  const dir = makeTempMigrations({
    "0001_init.sql": "CREATE TABLE t1 (id int);",
    "0002_next.sql": "CREATE TABLE t2 (id int);",
  });

  const executed = [];
  const appliedInDb = ["0001_init.sql"];

  const res = await runMigrations({
    databaseUrl: "postgres://user:pass@host/db",
    migrationsDir: dir,
    mode: "apply",
    logger: noopLogger(),
    createPool: () => ({
      connect: async () => ({
        query: async (sql, params) => {
          executed.push({ sql: sql.trim(), params });
          if (sql.includes("SELECT name FROM _migrations")) {
            return { rows: appliedInDb.map((name) => ({ name })) };
          }
          if (sql.includes("INSERT INTO _migrations")) {
            appliedInDb.push(params[0]);
          }
          return { rows: [] };
        },
        release: () => {},
      }),
      end: async () => {},
    }),
  });

  assert.equal(res.appliedCount, 1);
  assert.deepEqual(res.pending, ["0002_next.sql"]);
  assert.deepEqual(appliedInDb, ["0001_init.sql", "0002_next.sql"]);
  assert.ok(executed.some((e) => e.sql === "BEGIN"));
  assert.ok(executed.some((e) => e.sql === "CREATE TABLE t2 (id int);"));
  assert.ok(executed.some((e) => e.sql === "COMMIT"));
  assert.ok(!executed.some((e) => e.sql === "CREATE TABLE t1 (id int);"));
});

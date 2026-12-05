import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  getDatabaseHash,
  parseMigrateArgs,
  runMigrations,
  verifyCore00530054Precheck,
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

test("parseMigrateArgs parses apply, check, status, precheck-0053-0054, and --only modes", () => {
  assert.deepEqual(parseMigrateArgs([]), { mode: "apply", only: null });
  assert.deepEqual(parseMigrateArgs(["--check"]), { mode: "check", only: null });
  assert.deepEqual(parseMigrateArgs(["--status"]), { mode: "status", only: null });
  assert.deepEqual(parseMigrateArgs(["--precheck-0053-0054"]), { mode: "precheck-0053-0054", only: null });
  assert.deepEqual(parseMigrateArgs(["--only", "0055_core_block_outbox.sql"]), { mode: "apply", only: "0055_core_block_outbox.sql" });
  assert.deepEqual(
    parseMigrateArgs(["--only", "0053_profile_badges.sql", "--only", "0054_profile_blue_verified.sql"]),
    { mode: "apply", only: ["0053_profile_badges.sql", "0054_profile_blue_verified.sql"] },
  );
  assert.throws(() => parseMigrateArgs(["--unknown"]), /Unknown argument/);
  assert.throws(() => parseMigrateArgs(["--only"]), /Missing value for --only/);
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
            if (sql.includes("pg_try_advisory_lock")) {
              return { rows: [{ acquired: true }] };
            }
            if (sql.includes("pg_advisory_unlock")) {
              return { rows: [] };
            }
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
          if (sql.includes("pg_try_advisory_lock")) {
            return { rows: [{ acquired: true }] };
          }
          if (sql.includes("pg_advisory_unlock")) {
            return { rows: [] };
          }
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

test("runMigrations acquires advisory lock before history query and releases it on success", async () => {
  const dir = makeTempMigrations({ "0001_init.sql": "SELECT 1;" });
  const queries = [];

  await runMigrations({
    databaseUrl: "postgres://user:pass@host/db",
    migrationsDir: dir,
    mode: "apply",
    logger: noopLogger(),
    createPool: () => ({
      connect: async () => ({
        query: async (sql) => {
          queries.push(sql);
          if (sql.includes("pg_try_advisory_lock")) {
            return { rows: [{ acquired: true }] };
          }
          if (sql.includes("pg_advisory_unlock")) {
            return { rows: [] };
          }
          if (sql.includes("SELECT name FROM _migrations")) {
            return { rows: [] };
          }
          return { rows: [] };
        },
        release: () => {},
      }),
      end: async () => {},
    }),
  });

  const lockIdx = queries.findIndex((q) => q.includes("pg_try_advisory_lock"));
  const historyIdx = queries.findIndex((q) => q.includes("_migrations"));
  const unlockIdx = queries.findIndex((q) => q.includes("pg_advisory_unlock"));

  assert.ok(lockIdx >= 0);
  assert.ok(historyIdx >= 0);
  assert.ok(unlockIdx >= 0);
  assert.ok(lockIdx < historyIdx, "Advisory lock must be acquired before querying history");
  assert.ok(historyIdx < unlockIdx, "History query must happen before unlocking");
});

test("runMigrations throws timeout error when advisory lock cannot be acquired", async () => {
  const dir = makeTempMigrations({ "0001_init.sql": "SELECT 1;" });

  await assert.rejects(
    runMigrations({
      databaseUrl: "postgres://user:pass@host/db",
      migrationsDir: dir,
      mode: "apply",
      logger: noopLogger(),
      timeoutMs: 50,
      createPool: () => ({
        connect: async () => ({
          query: async (sql) => {
            if (sql.includes("pg_try_advisory_lock")) {
              return { rows: [{ acquired: false }] };
            }
            return { rows: [] };
          },
          release: () => {},
        }),
        end: async () => {},
      }),
    }),
    /Não foi possível adquirir o advisory lock/,
  );
});

test("runMigrations with --only rejects path traversal and non-existent migrations", async () => {
  const dir = makeTempMigrations({ "0001_init.sql": "SELECT 1;" });

  const baseOpts = {
    databaseUrl: "postgres://user:pass@host/db",
    migrationsDir: dir,
    mode: "apply",
    logger: noopLogger(),
    createPool: () => ({
      connect: async () => ({
        query: async (sql) => {
          if (sql.includes("pg_try_advisory_lock")) return { rows: [{ acquired: true }] };
          return { rows: [] };
        },
        release: () => {},
      }),
      end: async () => {},
    }),
  };

  // Path traversal rejection
  await assert.rejects(
    runMigrations({ ...baseOpts, only: "../0001_init.sql" }),
    /Invalid migration name for --only/,
  );
  await assert.rejects(
    runMigrations({ ...baseOpts, only: "subdir/0001_init.sql" }),
    /Invalid migration name for --only/,
  );

  // Non-existent migration rejection
  await assert.rejects(
    runMigrations({ ...baseOpts, only: "9999_nonexistent.sql" }),
    /not found in local migrations/,
  );
});

test("runMigrations with --only applies only the specified migration when pending", async () => {
  const dir = makeTempMigrations({
    "0001_init.sql": "CREATE TABLE t1 (id int);",
    "0055_core_block_outbox.sql": "CREATE TABLE t_outbox (id int);",
  });

  const executed = [];
  const appliedInDb = [];

  const res = await runMigrations({
    databaseUrl: "postgres://user:pass@host/db",
    migrationsDir: dir,
    mode: "apply",
    only: "0055_core_block_outbox.sql",
    logger: noopLogger(),
    createPool: () => ({
      connect: async () => ({
        query: async (sql, params) => {
          executed.push({ sql: sql.trim(), params });
          if (sql.includes("pg_try_advisory_lock")) return { rows: [{ acquired: true }] };
          if (sql.includes("SELECT name FROM _migrations")) return { rows: appliedInDb.map((name) => ({ name })) };
          if (sql.includes("INSERT INTO _migrations")) appliedInDb.push(params[0]);
          return { rows: [] };
        },
        release: () => {},
      }),
      end: async () => {},
    }),
  });

  assert.equal(res.appliedCount, 1);
  assert.deepEqual(res.pending, ["0055_core_block_outbox.sql"]);
  assert.deepEqual(appliedInDb, ["0055_core_block_outbox.sql"]);
  assert.ok(executed.some((e) => e.sql.includes("t_outbox")));
  assert.ok(!executed.some((e) => e.sql.includes("t1")));
});

test("runMigrations with multiple --only arguments applies only the specified migrations in order", async () => {
  const dir = makeTempMigrations({
    "0001_init.sql": "CREATE TABLE t_init (id int);",
    "0010_test_a.sql": "CREATE TABLE t10 (id int);",
    "0011_test_b.sql": "CREATE TABLE t11 (id int);",
    "0012_test_c.sql": "CREATE TABLE t12 (id int);",
  });

  const executed = [];
  const appliedInDb = [];

  const res = await runMigrations({
    databaseUrl: "postgres://user:pass@host/db",
    migrationsDir: dir,
    mode: "apply",
    only: ["0010_test_a.sql", "0011_test_b.sql"],
    logger: noopLogger(),
    createPool: () => ({
      connect: async () => ({
        query: async (sql, params) => {
          executed.push({ sql: sql.trim(), params });
          if (sql.includes("pg_try_advisory_lock")) return { rows: [{ acquired: true }] };
          if (sql.includes("SELECT name FROM _migrations")) return { rows: appliedInDb.map((name) => ({ name })) };
          if (sql.includes("INSERT INTO _migrations")) appliedInDb.push(params[0]);
          return { rows: [] };
        },
        release: () => {},
      }),
      end: async () => {},
    }),
  });

  assert.equal(res.appliedCount, 2);
  assert.deepEqual(res.pending, ["0010_test_a.sql", "0011_test_b.sql"]);
  assert.deepEqual(appliedInDb, ["0010_test_a.sql", "0011_test_b.sql"]);
  assert.ok(executed.some((e) => e.sql.includes("t10")));
  assert.ok(executed.some((e) => e.sql.includes("t11")));
  assert.ok(!executed.some((e) => e.sql.includes("t_init")));
  assert.ok(!executed.some((e) => e.sql.includes("t12")));
});

test("parseMigrateArgs rejects duplicate --only, argument conflicts, and path traversal", () => {
  // duplicata em '--only'
  assert.throws(
    () =>
      parseMigrateArgs([
        "--only",
        "0053_profile_badges.sql",
        "--only",
        "0053_profile_badges.sql",
      ]),
    /Duplicate --only argument/,
  );

  // conflito de argumentos
  assert.throws(
    () =>
      parseMigrateArgs([
        "--only",
        "0053_profile_badges.sql",
        "--status",
      ]),
    /Cannot combine --only with --status/,
  );
  assert.throws(
    () =>
      parseMigrateArgs([
        "--status",
        "--only",
        "0053_profile_badges.sql",
      ]),
    /Cannot combine --only with --status/,
  );
  assert.throws(
    () =>
      parseMigrateArgs([
        "--only",
        "0053_profile_badges.sql",
        "--check",
      ]),
    /Cannot combine --only with --check/,
  );
  assert.throws(
    () =>
      parseMigrateArgs([
        "--check",
        "--only",
        "0053_profile_badges.sql",
      ]),
    /Cannot combine --only with --check/,
  );
  assert.throws(
    () =>
      parseMigrateArgs([
        "--only",
        "0053_profile_badges.sql",
        "--precheck-0053-0054",
      ]),
    /Cannot combine --only with --precheck-0053-0054/,
  );
  assert.throws(
    () =>
      parseMigrateArgs([
        "--check",
        "--status",
      ]),
    /Cannot combine multiple mode flags/,
  );

  // path traversal
  assert.throws(
    () => parseMigrateArgs(["--only", "../etc/passwd"]),
    /path traversal characters are prohibited/,
  );

  // migration inexistente quando lista local é informada
  assert.throws(
    () =>
      parseMigrateArgs(
        ["--only", "9999_nonexistent.sql"],
        ["0053_profile_badges.sql"],
      ),
    /not found in local migrations/,
  );
});

test("verifyCore00530054Precheck: estados permitidos A, B, C e rejeições", () => {
  const localEntries = [
    "0001_auth.sql",
    "0053_profile_badges.sql",
    "0054_profile_blue_verified.sql",
    "0055_core_block_outbox.sql",
  ];

  // Estado A: 0053 e 0054 pendentes, 0055 registrada
  const resA = verifyCore00530054Precheck({
    applied: ["0001_auth.sql", "0055_core_block_outbox.sql"],
    pending: ["0053_profile_badges.sql", "0054_profile_blue_verified.sql"],
    migrationEntries: localEntries,
  });
  assert.equal(resA.valid, true);
  assert.equal(resA.state, "A");

  // Estado B: 0053 aplicada, 0054 pendente, 0055 registrada
  const resB = verifyCore00530054Precheck({
    applied: ["0001_auth.sql", "0053_profile_badges.sql", "0055_core_block_outbox.sql"],
    pending: ["0054_profile_blue_verified.sql"],
    migrationEntries: localEntries,
  });
  assert.equal(resB.valid, true);
  assert.equal(resB.state, "B");

  // Estado C: 0053, 0054 e 0055 já registradas (nenhuma pendente)
  const resC = verifyCore00530054Precheck({
    applied: [
      "0001_auth.sql",
      "0053_profile_badges.sql",
      "0054_profile_blue_verified.sql",
      "0055_core_block_outbox.sql",
    ],
    pending: [],
    migrationEntries: localEntries,
  });
  assert.equal(resC.valid, true);
  assert.equal(resC.state, "C");

  // Rejeição: 0055 ausente
  assert.throws(
    () =>
      verifyCore00530054Precheck({
        applied: ["0001_auth.sql"],
        pending: ["0053_profile_badges.sql", "0054_profile_blue_verified.sql"],
        migrationEntries: localEntries,
      }),
    /migration "0055_core_block_outbox\.sql" must be registered in _migrations/,
  );

  // Rejeição: migration inesperada pendente
  assert.throws(
    () =>
      verifyCore00530054Precheck({
        applied: ["0055_core_block_outbox.sql"],
        pending: [
          "0001_auth.sql",
          "0053_profile_badges.sql",
          "0054_profile_blue_verified.sql",
        ],
        migrationEntries: localEntries,
      }),
    /unexpected pending migration\(s\): 0001_auth\.sql/,
  );

  // Rejeição: histórico com migration desconhecida
  assert.throws(
    () =>
      verifyCore00530054Precheck({
        applied: ["0055_core_block_outbox.sql", "9999_unknown.sql"],
        pending: ["0053_profile_badges.sql", "0054_profile_blue_verified.sql"],
        migrationEntries: localEntries,
      }),
    /unexpected migration\(s\) found in history: 9999_unknown\.sql/,
  );
});

// 1. Estado A: executa 0053 e 0054, nessa ordem.
test("1. Estado A: executa 0053 e 0054, nessa ordem", async () => {
  const dir = makeTempMigrations({
    "0001_auth.sql": "SELECT 1;",
    "0053_profile_badges.sql": "CREATE TABLE t53 (id int);",
    "0054_profile_blue_verified.sql": "CREATE TABLE t54 (id int);",
    "0055_core_block_outbox.sql": "SELECT 1;",
  });

  const executed = [];
  const appliedInDb = ["0001_auth.sql", "0055_core_block_outbox.sql"];

  const res = await runMigrations({
    databaseUrl: "postgres://user:pass@host/db",
    migrationsDir: dir,
    mode: "apply",
    only: ["0053_profile_badges.sql", "0054_profile_blue_verified.sql"],
    logger: noopLogger(),
    createPool: () => ({
      connect: async () => ({
        query: async (sql, params) => {
          executed.push({ sql: sql.trim(), params });
          if (sql.includes("pg_try_advisory_lock")) return { rows: [{ acquired: true }] };
          if (sql.includes("SELECT name FROM _migrations")) return { rows: appliedInDb.map((name) => ({ name })) };
          if (sql.includes("INSERT INTO _migrations")) appliedInDb.push(params[0]);
          return { rows: [] };
        },
        release: () => {},
      }),
      end: async () => {},
    }),
  });

  assert.equal(res.appliedCount, 2);
  assert.deepEqual(res.pending, ["0053_profile_badges.sql", "0054_profile_blue_verified.sql"]);
  assert.deepEqual(appliedInDb, [
    "0001_auth.sql",
    "0055_core_block_outbox.sql",
    "0053_profile_badges.sql",
    "0054_profile_blue_verified.sql",
  ]);

  const idx53 = executed.findIndex((e) => e.sql.includes("t53"));
  const idx54 = executed.findIndex((e) => e.sql.includes("t54"));
  assert.ok(idx53 >= 0);
  assert.ok(idx54 >= 0);
  assert.ok(idx53 < idx54, "0053 must be executed before 0054");
});

// 2. Estado B: executa somente 0054.
test("2. Estado B: executa somente 0054", async () => {
  const dir = makeTempMigrations({
    "0001_auth.sql": "SELECT 1;",
    "0053_profile_badges.sql": "CREATE TABLE t53 (id int);",
    "0054_profile_blue_verified.sql": "CREATE TABLE t54 (id int);",
    "0055_core_block_outbox.sql": "SELECT 1;",
  });

  const executed = [];
  const appliedInDb = ["0001_auth.sql", "0053_profile_badges.sql", "0055_core_block_outbox.sql"];

  const res = await runMigrations({
    databaseUrl: "postgres://user:pass@host/db",
    migrationsDir: dir,
    mode: "apply",
    only: ["0053_profile_badges.sql", "0054_profile_blue_verified.sql"],
    logger: noopLogger(),
    createPool: () => ({
      connect: async () => ({
        query: async (sql, params) => {
          executed.push({ sql: sql.trim(), params });
          if (sql.includes("pg_try_advisory_lock")) return { rows: [{ acquired: true }] };
          if (sql.includes("SELECT name FROM _migrations")) return { rows: appliedInDb.map((name) => ({ name })) };
          if (sql.includes("INSERT INTO _migrations")) appliedInDb.push(params[0]);
          return { rows: [] };
        },
        release: () => {},
      }),
      end: async () => {},
    }),
  });

  assert.equal(res.appliedCount, 1);
  assert.deepEqual(res.pending, ["0054_profile_blue_verified.sql"]);
  assert.ok(!executed.some((e) => e.sql.includes("t53")));
  assert.ok(executed.some((e) => e.sql.includes("t54")));
});

// 3. Estado C: não executa DDL e retorna 'appliedCount: 0'.
test("3. Estado C: não executa DDL e retorna 'appliedCount: 0'", async () => {
  const dir = makeTempMigrations({
    "0001_auth.sql": "SELECT 1;",
    "0053_profile_badges.sql": "CREATE TABLE t53 (id int);",
    "0054_profile_blue_verified.sql": "CREATE TABLE t54 (id int);",
    "0055_core_block_outbox.sql": "SELECT 1;",
  });

  const executed = [];
  const appliedInDb = [
    "0001_auth.sql",
    "0053_profile_badges.sql",
    "0054_profile_blue_verified.sql",
    "0055_core_block_outbox.sql",
  ];

  const res = await runMigrations({
    databaseUrl: "postgres://user:pass@host/db",
    migrationsDir: dir,
    mode: "apply",
    only: ["0053_profile_badges.sql", "0054_profile_blue_verified.sql"],
    logger: noopLogger(),
    createPool: () => ({
      connect: async () => ({
        query: async (sql, params) => {
          executed.push({ sql: sql.trim(), params });
          if (sql.includes("pg_try_advisory_lock")) return { rows: [{ acquired: true }] };
          if (sql.includes("SELECT name FROM _migrations")) return { rows: appliedInDb.map((name) => ({ name })) };
          return { rows: [] };
        },
        release: () => {},
      }),
      end: async () => {},
    }),
  });

  assert.equal(res.appliedCount, 0);
  assert.deepEqual(res.pending, []);
  assert.ok(!executed.some((e) => e.sql.includes("t53")));
  assert.ok(!executed.some((e) => e.sql.includes("t54")));
  assert.ok(!executed.some((e) => e.sql === "BEGIN"));
});

// 4. Terceira migration pendente: aborta antes de qualquer DDL.
test("4. Terceira migration pendente: aborta antes de qualquer DDL", async () => {
  const dir = makeTempMigrations({
    "0001_auth.sql": "SELECT 1;",
    "0053_profile_badges.sql": "CREATE TABLE t53 (id int);",
    "0054_profile_blue_verified.sql": "CREATE TABLE t54 (id int);",
    "0055_core_block_outbox.sql": "SELECT 1;",
    "0056_future.sql": "CREATE TABLE t56 (id int);",
  });

  const executed = [];
  const appliedInDb = ["0001_auth.sql", "0055_core_block_outbox.sql"];

  await assert.rejects(
    runMigrations({
      databaseUrl: "postgres://user:pass@host/db",
      migrationsDir: dir,
      mode: "apply",
      only: ["0053_profile_badges.sql", "0054_profile_blue_verified.sql"],
      logger: noopLogger(),
      createPool: () => ({
        connect: async () => ({
          query: async (sql, params) => {
            executed.push({ sql: sql.trim(), params });
            if (sql.includes("pg_try_advisory_lock")) return { rows: [{ acquired: true }] };
            if (sql.includes("SELECT name FROM _migrations")) return { rows: appliedInDb.map((name) => ({ name })) };
            return { rows: [] };
          },
          release: () => {},
        }),
        end: async () => {},
      }),
    }),
    /unexpected pending migration\(s\): 0056_future\.sql/,
  );

  // Comprovação: NENHUM DDL ou transação de migration foi executado
  assert.ok(!executed.some((e) => e.sql.includes("t53")));
  assert.ok(!executed.some((e) => e.sql.includes("t54")));
  assert.ok(!executed.some((e) => e.sql.includes("t56")));
  assert.ok(!executed.some((e) => e.sql === "BEGIN"));
  // O advisory lock foi liberado
  assert.ok(executed.some((e) => e.sql.includes("pg_advisory_unlock")));
});

// 5. Terceira migration pendente surgida depois do pre-check: também aborta antes de qualquer DDL.
test("5. Terceira migration pendente surgida depois do pre-check: também aborta antes de qualquer DDL", async () => {
  const dir = makeTempMigrations({
    "0001_auth.sql": "SELECT 1;",
    "0053_profile_badges.sql": "CREATE TABLE t53 (id int);",
    "0054_profile_blue_verified.sql": "CREATE TABLE t54 (id int);",
    "0055_core_block_outbox.sql": "SELECT 1;",
  });

  // Passo 1: Pre-check anterior passou com Estado A
  const precheck = await runMigrations({
    databaseUrl: "postgres://user:pass@host/db",
    migrationsDir: dir,
    mode: "precheck-0053-0054",
    logger: noopLogger(),
    createPool: () => ({
      connect: async () => ({
        query: async (sql) => {
          if (sql.includes("pg_try_advisory_lock")) return { rows: [{ acquired: true }] };
          if (sql.includes("to_regclass")) return { rows: [{ table_name: "_migrations" }] };
          if (sql.includes("SELECT name FROM _migrations")) {
            return { rows: [{ name: "0001_auth.sql" }, { name: "0055_core_block_outbox.sql" }] };
          }
          return { rows: [] };
        },
        release: () => {},
      }),
      end: async () => {},
    }),
  });
  assert.equal(precheck.precheckState, "A");

  // Passo 2: Entre o pre-check e o apply, uma nova migration 0057_unexpected.sql foi adicionada
  writeFileSync(join(dir, "0057_unexpected.sql"), "CREATE TABLE t57 (id int);", "utf8");

  // Passo 3: O apply deve detectar a nova migration sob advisory lock e abortar antes de qualquer DDL
  const executed = [];
  await assert.rejects(
    runMigrations({
      databaseUrl: "postgres://user:pass@host/db",
      migrationsDir: dir,
      mode: "apply",
      only: ["0053_profile_badges.sql", "0054_profile_blue_verified.sql"],
      logger: noopLogger(),
      createPool: () => ({
        connect: async () => ({
          query: async (sql, params) => {
            executed.push({ sql: sql.trim(), params });
            if (sql.includes("pg_try_advisory_lock")) return { rows: [{ acquired: true }] };
            if (sql.includes("SELECT name FROM _migrations")) {
              return { rows: [{ name: "0001_auth.sql" }, { name: "0055_core_block_outbox.sql" }] };
            }
            return { rows: [] };
          },
          release: () => {},
        }),
        end: async () => {},
      }),
    }),
    /unexpected pending migration\(s\): 0057_unexpected\.sql/,
  );

  assert.ok(!executed.some((e) => e.sql.includes("t53")));
  assert.ok(!executed.some((e) => e.sql.includes("t54")));
  assert.ok(!executed.some((e) => e.sql.includes("t57")));
  assert.ok(!executed.some((e) => e.sql === "BEGIN"));
  assert.ok(executed.some((e) => e.sql.includes("pg_advisory_unlock")));
});

// 6. 0053 aplicada e 0054 pendente: nunca reaplica 0053.
test("6. 0053 aplicada e 0054 pendente: nunca reaplica 0053", async () => {
  const dir = makeTempMigrations({
    "0001_auth.sql": "SELECT 1;",
    "0053_profile_badges.sql": "CREATE TABLE t53 (id int);",
    "0054_profile_blue_verified.sql": "CREATE TABLE t54 (id int);",
    "0055_core_block_outbox.sql": "SELECT 1;",
  });

  const executed = [];
  const appliedInDb = ["0001_auth.sql", "0053_profile_badges.sql", "0055_core_block_outbox.sql"];

  const res = await runMigrations({
    databaseUrl: "postgres://user:pass@host/db",
    migrationsDir: dir,
    mode: "apply",
    only: ["0053_profile_badges.sql", "0054_profile_blue_verified.sql"],
    logger: noopLogger(),
    createPool: () => ({
      connect: async () => ({
        query: async (sql, params) => {
          executed.push({ sql: sql.trim(), params });
          if (sql.includes("pg_try_advisory_lock")) return { rows: [{ acquired: true }] };
          if (sql.includes("SELECT name FROM _migrations")) return { rows: appliedInDb.map((name) => ({ name })) };
          if (sql.includes("INSERT INTO _migrations")) appliedInDb.push(params[0]);
          return { rows: [] };
        },
        release: () => {},
      }),
      end: async () => {},
    }),
  });

  assert.equal(res.appliedCount, 1);
  assert.ok(!executed.some((e) => e.sql.includes("t53")));
  assert.ok(executed.some((e) => e.sql.includes("t54")));
});

// 7. Lock indisponível: aborta sem executar migration.
test("7. Lock indisponível: aborta sem executar migration", async () => {
  const dir = makeTempMigrations({
    "0053_profile_badges.sql": "CREATE TABLE t53 (id int);",
    "0054_profile_blue_verified.sql": "CREATE TABLE t54 (id int);",
    "0055_core_block_outbox.sql": "SELECT 1;",
  });

  const executed = [];
  await assert.rejects(
    runMigrations({
      databaseUrl: "postgres://user:pass@host/db",
      migrationsDir: dir,
      mode: "apply",
      only: ["0053_profile_badges.sql", "0054_profile_blue_verified.sql"],
      logger: noopLogger(),
      timeoutMs: 50,
      createPool: () => ({
        connect: async () => ({
          query: async (sql) => {
            executed.push({ sql: sql.trim() });
            if (sql.includes("pg_try_advisory_lock")) return { rows: [{ acquired: false }] };
            return { rows: [] };
          },
          release: () => {},
        }),
        end: async () => {},
      }),
    }),
    /Não foi possível adquirir o advisory lock/,
  );

  assert.ok(!executed.some((e) => e.sql.includes("t53")));
  assert.ok(!executed.some((e) => e.sql.includes("t54")));
  assert.ok(!executed.some((e) => e.sql.includes("_migrations")));
});

// 8. Exceção durante aplicação: libera o advisory lock.
test("8. Exceção durante aplicação: libera o advisory lock", async () => {
  const dir = makeTempMigrations({
    "0053_profile_badges.sql": "SYNTAX ERROR SQL;",
    "0054_profile_blue_verified.sql": "CREATE TABLE t54 (id int);",
    "0055_core_block_outbox.sql": "SELECT 1;",
  });

  const executed = [];
  await assert.rejects(
    runMigrations({
      databaseUrl: "postgres://user:pass@host/db",
      migrationsDir: dir,
      mode: "apply",
      only: ["0053_profile_badges.sql", "0054_profile_blue_verified.sql"],
      logger: noopLogger(),
      createPool: () => ({
        connect: async () => ({
          query: async (sql) => {
            executed.push({ sql: sql.trim() });
            if (sql.includes("pg_try_advisory_lock")) return { rows: [{ acquired: true }] };
            if (sql.includes("SELECT name FROM _migrations")) {
              return { rows: [{ name: "0055_core_block_outbox.sql" }] };
            }
            if (sql.includes("SYNTAX ERROR")) {
              throw new Error("syntax error at or near SYNTAX");
            }
            return { rows: [] };
          },
          release: () => {},
        }),
        end: async () => {},
      }),
    }),
    /syntax error at or near SYNTAX/,
  );

  assert.ok(executed.some((e) => e.sql === "ROLLBACK"));
  assert.ok(executed.some((e) => e.sql.includes("pg_advisory_unlock")));
});

// 9. Histórico contendo migration desconhecida: aborta.
test("9. Histórico contendo migration desconhecida: aborta", async () => {
  const dir = makeTempMigrations({
    "0053_profile_badges.sql": "CREATE TABLE t53 (id int);",
    "0054_profile_blue_verified.sql": "CREATE TABLE t54 (id int);",
    "0055_core_block_outbox.sql": "SELECT 1;",
  });

  const executed = [];
  await assert.rejects(
    runMigrations({
      databaseUrl: "postgres://user:pass@host/db",
      migrationsDir: dir,
      mode: "apply",
      only: ["0053_profile_badges.sql", "0054_profile_blue_verified.sql"],
      logger: noopLogger(),
      createPool: () => ({
        connect: async () => ({
          query: async (sql) => {
            executed.push({ sql: sql.trim() });
            if (sql.includes("pg_try_advisory_lock")) return { rows: [{ acquired: true }] };
            if (sql.includes("SELECT name FROM _migrations")) {
              return {
                rows: [
                  { name: "0055_core_block_outbox.sql" },
                  { name: "unknown_custom_migration.sql" },
                ],
              };
            }
            return { rows: [] };
          },
          release: () => {},
        }),
        end: async () => {},
      }),
    }),
    /unexpected migration\(s\) found in history: unknown_custom_migration\.sql/,
  );

  assert.ok(!executed.some((e) => e.sql.includes("t53")));
  assert.ok(!executed.some((e) => e.sql.includes("t54")));
  assert.ok(!executed.some((e) => e.sql === "BEGIN"));
  assert.ok(executed.some((e) => e.sql.includes("pg_advisory_unlock")));
});

// 10. Modo '--precheck-0053-0054': continua read-only.
test("10. Modo '--precheck-0053-0054': continua read-only", async () => {
  const dir = makeTempMigrations({
    "0001_auth.sql": "SELECT 1;",
    "0053_profile_badges.sql": "SELECT 1;",
    "0054_profile_blue_verified.sql": "SELECT 1;",
    "0055_core_block_outbox.sql": "SELECT 1;",
  });

  const executed = [];
  const res = await runMigrations({
    databaseUrl: "postgres://user:pass@host/db",
    migrationsDir: dir,
    mode: "precheck-0053-0054",
    logger: noopLogger(),
    createPool: () => ({
      connect: async () => ({
        query: async (sql) => {
          executed.push({ sql: sql.trim() });
          if (sql.includes("pg_try_advisory_lock")) return { rows: [{ acquired: true }] };
          if (sql.includes("to_regclass")) return { rows: [{ table_name: "_migrations" }] };
          if (sql.includes("SELECT name FROM _migrations")) {
            return { rows: [{ name: "0001_auth.sql" }, { name: "0055_core_block_outbox.sql" }] };
          }
          return { rows: [] };
        },
        release: () => {},
      }),
      end: async () => {},
    }),
  });

  assert.equal(res.precheckState, "A");
  assert.equal(res.appliedCount, 0);

  // Assert strictly read-only: no writes, no DDL, no BEGIN/COMMIT
  assert.ok(!executed.some((e) => e.sql === "BEGIN"));
  assert.ok(!executed.some((e) => e.sql === "COMMIT"));
  assert.ok(!executed.some((e) => e.sql.includes("CREATE TABLE")));
  assert.ok(!executed.some((e) => e.sql.includes("INSERT INTO")));
  assert.ok(executed.some((e) => e.sql.includes("pg_advisory_unlock")));
});





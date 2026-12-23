import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  parseBootstrapCore2Args,
  resolveCore2PathWithinRoot,
  resolveCore2MigrationPath,
  validateOfficialMigrationRoot,
  resolveCore2MigrationPlan,
  validateCore2TargetEnv,
  runBootstrapCore2,
  CORE2_MIGRATION_MANIFEST,
} from "./bootstrap-core2.mjs";
import { CORE2_MIGRATIONS_TABLE } from "./migration-plan.mjs";

function createPgClientAdapter(pglite) {
  return {
    async query(text, params = []) {
      const normalized = text.trim();
      if (/^SELECT pg_try_advisory_lock/i.test(normalized)) {
        return { rows: [{ acquired: true }] };
      }
      if (/^SELECT pg_advisory_unlock/i.test(normalized)) {
        return { rows: [{ pg_advisory_unlock: true }] };
      }
      if (/^BEGIN$/i.test(normalized)) {
        await pglite.exec("BEGIN");
        return { rows: [] };
      }
      if (/^COMMIT$/i.test(normalized)) {
        await pglite.exec("COMMIT");
        return { rows: [] };
      }
      if (/^ROLLBACK$/i.test(normalized)) {
        await pglite.exec("ROLLBACK");
        return { rows: [] };
      }
      if (params.length === 0) {
        const results = await pglite.exec(text);
        const last = results[results.length - 1];
        return { rows: last?.rows ?? [] };
      }
      const res = await pglite.query(text, params);
      return { rows: res.rows ?? [] };
    },
    release() {},
  };
}

function createSimulatedClient({
  appliedMigrations = Object.keys(CORE2_MIGRATION_MANIFEST),
} = {}) {
  const queries = [];
  const migrationSqlAttempts = [];
  const tables = appliedMigrations.length
    ? [
        CORE2_MIGRATIONS_TABLE,
        "user",
        "session",
        "account",
        "verification",
        "catalog_airing_schedule",
        "catalog_weekly_recurrence",
        "admin_settings",
        "catalog_episode",
      ]
    : [CORE2_MIGRATIONS_TABLE];
  const normalizeQuery = (query) => query.trim().replace(/\s+/g, " ").toLowerCase();
  const allowedQueries = new Set([
    normalizeQuery(
      "SELECT current_database() AS db, pg_is_in_recovery() AS in_recovery",
    ),
    normalizeQuery("SELECT pg_try_advisory_lock($1::bigint) AS acquired"),
    normalizeQuery("SELECT pg_advisory_unlock($1::bigint)"),
    normalizeQuery("BEGIN"),
    normalizeQuery("ROLLBACK"),
    normalizeQuery(`
      SELECT table_name
      FROM information_schema.tables
      WHERE table_schema = 'public'
        AND table_type = 'BASE TABLE'
        AND table_name = ANY($1::text[])
      ORDER BY table_name
    `),
    normalizeQuery(
      `SELECT name FROM public."${CORE2_MIGRATIONS_TABLE}" ORDER BY name`,
    ),
    normalizeQuery(`
      CREATE TABLE IF NOT EXISTS public."${CORE2_MIGRATIONS_TABLE}" (
        "name" text PRIMARY KEY,
        "applied_at" timestamptz NOT NULL DEFAULT now()
      )
    `),
    ...tables
      .filter((table) => table !== CORE2_MIGRATIONS_TABLE)
      .map((table) =>
        normalizeQuery(
          `SELECT count(*)::bigint AS total FROM public."${table}"`,
        ),
      ),
  ]);
  return {
    queries,
    migrationSqlAttempts,
    migrationSqlExecuted: false,
    async query(text) {
      const normalized = text.trim();
      queries.push(normalized);
      if (!allowedQueries.has(normalizeQuery(text))) {
        migrationSqlAttempts.push(text);
        throw new Error(
          `Migration SQL is forbidden in the simulated client: ${normalized}`,
        );
      }
      if (/^SELECT current_database\(\)/i.test(normalized)) {
        return { rows: [{ db: "simulated-core2", in_recovery: false }] };
      }
      if (/^SELECT pg_try_advisory_lock/i.test(normalized)) {
        return { rows: [{ acquired: true }] };
      }
      if (/^SELECT pg_advisory_unlock/i.test(normalized)) {
        return { rows: [{ pg_advisory_unlock: true }] };
      }
      if (normalized === "BEGIN" || normalized === "ROLLBACK") {
        return { rows: [] };
      }
      if (normalized.includes("information_schema.tables")) {
        return { rows: tables.map((table_name) => ({ table_name })) };
      }
      if (/^SELECT count\(\*\)::bigint AS total FROM public\./i.test(normalized)) {
        return { rows: [{ total: "0" }] };
      }
      if (
        normalized ===
        `SELECT name FROM public."${CORE2_MIGRATIONS_TABLE}" ORDER BY name`
      ) {
        return { rows: appliedMigrations.map((name) => ({ name })) };
      }
      if (
        normalized.startsWith(
          `CREATE TABLE IF NOT EXISTS public."${CORE2_MIGRATIONS_TABLE}"`,
        )
      ) {
        return { rows: [] };
      }
      throw new Error(`Unexpected query in simulated client: ${normalized}`);
    },
  };
}

const noopLogger = { log() {}, warn() {}, error() {} };

test("simulated client explicitly rejects migration SQL", async () => {
  const client = createSimulatedClient();
  for (const sql of [
    'CREATE TABLE "user" ("id" text PRIMARY KEY)',
    'ALTER TABLE "user" ADD COLUMN "active" boolean',
    'INSERT INTO "user" ("id") VALUES (\'u1\')',
    'UPDATE "user" SET "name" = \'changed\'',
    'DELETE FROM "user"',
    "SELECT 1;",
  ]) {
    await assert.rejects(client.query(sql), /Migration SQL is forbidden/);
  }
});

test("parseBootstrapCore2Args selects only authorized CORE 2 migrations", () => {
  assert.throws(
    () => parseBootstrapCore2Args(["--apply"]),
    /BLOQUEIO.*--confirm-target=DATABASE_URL_CORE_2/,
  );
  assert.throws(
    () => parseBootstrapCore2Args(["--apply", "--confirm-target=DATABASE_URL"]),
    /BLOQUEIO.*--confirm-target=DATABASE_URL_CORE_2/,
  );
  assert.throws(
    () => parseBootstrapCore2Args(["--apply", "--confirm-target=database_url_core_2"]),
    /BLOQUEIO.*--confirm-target=DATABASE_URL_CORE_2/,
  );
  assert.throws(
    () => parseBootstrapCore2Args(["--apply", "--confirm-target="]),
    /BLOQUEIO.*--confirm-target=DATABASE_URL_CORE_2/,
  );
  assert.throws(
    () => parseBootstrapCore2Args(["--unknown"]),
    /Argumento desconhecido/,
  );
  assert.equal(parseBootstrapCore2Args(["--check"]).mode, "check");
  const initialMigrations = [
    "0001_auth.sql",
    "0002_calendar_schedule.sql",
    "0003_recent_episodes_minimal.sql",
  ];
  assert.deepEqual(parseBootstrapCore2Args(["--check"]).migrations, initialMigrations);
  assert.deepEqual(
    parseBootstrapCore2Args(["--check", `--migrations=${initialMigrations.join(",")}`])
      .migrations,
    initialMigrations,
  );
  assert.deepEqual(
    parseBootstrapCore2Args(["--check", "--migrations", initialMigrations.join(",")])
      .migrations,
    initialMigrations,
  );
  assert.equal(
    parseBootstrapCore2Args(["--apply", "--confirm-target=DATABASE_URL_CORE_2"]).mode,
    "apply",
  );
});

test("parseBootstrapCore2Args rejects unapproved, path-based, and duplicate migrations", () => {
  for (const name of [
    "0002_profile.sql",
    "0003_comments.sql",
    "0008_user_follow.sql",
    "0019_catalog_entities.sql",
    "0034_episode_sources.sql",
    "migrations/0001_auth.sql",
    "../0001_auth.sql",
    "/tmp/0001_auth.sql",
  ]) {
    assert.throws(
      () => parseBootstrapCore2Args(["--check", `--migrations=${name}`]),
      /fora da allowlist/,
    );
  }

  assert.throws(
    () => parseBootstrapCore2Args(["--check", "--migrations=0001_auth.sql,0001_auth.sql"]),
    /nomes duplicados/,
  );
  assert.throws(
    () => parseBootstrapCore2Args(["--check", "--migrations="]),
    /Valor ausente para --migrations/,
  );
  assert.throws(
    () => parseBootstrapCore2Args(["--check", "--migrations-dir", "/tmp/alternate-migrations"]),
    /Argumento desconhecido: --migrations-dir/,
  );
  assert.throws(
    () =>
      parseBootstrapCore2Args([
        "--check",
        "--migrations=0001_auth.sql",
        "--migrations=0001_auth.sql",
      ]),
    /apenas uma vez/,
  );
});

test("migration paths are restricted to official, existing regular files", async () => {
  const officialFile = await resolveCore2MigrationPath("0001_auth.sql");
  const expectedOfficialFile = await realpath(
    fileURLToPath(new URL("../migrations/core2/0001_auth.sql", import.meta.url)),
  );
  assert.equal(officialFile, expectedOfficialFile);

  await assert.rejects(
    resolveCore2MigrationPath("../0001_auth.sql"),
    /fora da allowlist/,
  );

  const testRoot = await mkdtemp(join(tmpdir(), "core2-bootstrap-paths-"));
  try {
    const authorizedRoot = join(testRoot, "migrations");
    const alternateRoot = join(testRoot, "alternate");
    await mkdir(authorizedRoot);
    await mkdir(alternateRoot);
    const alternateFile = join(alternateRoot, "0001_auth.sql");
    await writeFile(alternateFile, "SELECT 1;");

    await assert.rejects(
      resolveCore2PathWithinRoot(authorizedRoot, alternateFile),
      /fora da raiz autorizada/,
    );

    const externalLink = join(authorizedRoot, "linked.sql");
    await symlink(alternateFile, externalLink);
    await assert.rejects(
      resolveCore2PathWithinRoot(authorizedRoot, externalLink),
      /fora da raiz autorizada/,
    );

    await assert.rejects(
      resolveCore2PathWithinRoot(authorizedRoot, join(authorizedRoot, "missing.sql")),
      /inexistente ou inválido/,
    );
    await assert.rejects(
      resolveCore2PathWithinRoot(authorizedRoot, authorizedRoot),
      /não é um arquivo regular/,
    );
    await assert.rejects(
      resolveCore2PathWithinRoot(
        authorizedRoot,
        `${authorizedRoot}/../alternate/0001_auth.sql`,
      ),
      /Traversal de caminho/,
    );
  } finally {
    await rm(testRoot, { recursive: true, force: true });
  }
});

test("official migration root rejects an external directory symlink", async () => {
  const testRoot = await mkdtemp(join(tmpdir(), "core2-bootstrap-root-"));
  try {
    const repoRoot = join(testRoot, "repository");
    const officialMigrationsParent = join(repoRoot, "migrations");
    const externalMigrations = join(testRoot, "external-migrations");
    await mkdir(officialMigrationsParent, { recursive: true });
    await mkdir(externalMigrations);
    const migrationLink = join(officialMigrationsParent, "core2");
    await symlink(externalMigrations, migrationLink, "dir");

    await assert.rejects(
      validateOfficialMigrationRoot(repoRoot, migrationLink),
      /não corresponde ao diretório oficial/,
    );
  } finally {
    await rm(testRoot, { recursive: true, force: true });
  }
});

test("migration plan topologically orders selected migrations and checks dependencies", () => {
  const manifest = {
    "0001_base.sql": { dependencies: [] },
    "0002_calendar.sql": { dependencies: ["0001_base.sql"] },
  };
  const availableMigrationNames = Object.keys(manifest);

  const ordered = resolveCore2MigrationPlan({
    requestedMigrations: ["0002_calendar.sql", "0001_base.sql"],
    availableMigrationNames,
    manifest,
  });
  assert.deepEqual(ordered.selectedMigrations, [
    "0001_base.sql",
    "0002_calendar.sql",
  ]);
  assert.deepEqual(ordered.pendingMigrations.map((m) => m.name), [
    "0001_base.sql",
    "0002_calendar.sql",
  ]);

  const alreadyAppliedDependency = resolveCore2MigrationPlan({
    requestedMigrations: ["0002_calendar.sql"],
    availableMigrationNames,
    appliedMigrationNames: ["0001_base.sql"],
    manifest,
  });
  assert.deepEqual(
    alreadyAppliedDependency.pendingMigrations.map((m) => m.name),
    ["0002_calendar.sql"],
  );
});

test("migration plan rejects missing, unknown, unauthorized, and cyclic dependencies", () => {
  const manifest = {
    "0001_base.sql": { dependencies: [] },
    "0002_calendar.sql": { dependencies: ["0001_base.sql"] },
  };
  const availableMigrationNames = Object.keys(manifest);

  assert.throws(
    () =>
      resolveCore2MigrationPlan({
        requestedMigrations: ["0002_calendar.sql"],
        availableMigrationNames,
        manifest,
      }),
    /não aplicada nem selecionada/,
  );

  assert.throws(
    () =>
      resolveCore2MigrationPlan({
        requestedMigrations: ["0001_base.sql"],
        availableMigrationNames,
        manifest: {
          "0001_base.sql": { dependencies: ["0009_unapproved.sql"] },
        },
        appliedMigrationNames: ["0009_unapproved.sql"],
      }),
    /desconhecida ou não autorizada/,
  );

  assert.throws(
    () =>
      resolveCore2MigrationPlan({
        requestedMigrations: ["0001_base.sql", "0002_calendar.sql"],
        availableMigrationNames,
        manifest: {
          "0001_base.sql": { dependencies: ["0002_calendar.sql"] },
          "0002_calendar.sql": { dependencies: ["0001_base.sql"] },
        },
      }),
    /Dependência cíclica/,
  );

  assert.throws(
    () =>
      resolveCore2MigrationPlan({
        requestedMigrations: ["0003_unknown.sql"],
        availableMigrationNames: ["0003_unknown.sql"],
        manifest,
      }),
    /fora da allowlist/,
  );
});

test("validateCore2TargetEnv blocks collision with legacy DATABASE_URL or isolated DBs", () => {
  assert.throws(
    () =>
      validateCore2TargetEnv({
        DATABASE_URL_CORE_2:
          "postgresql://u:p@ep-old-1.us-east-2.aws.neon.tech/neondb",
        DATABASE_URL:
          "postgresql://u2:p2@ep-old-1-pooler.us-east-2.aws.neon.tech/neondb",
      }),
    /BLOQUEIO DE ISOLAMENTO.*DATABASE_URL/,
  );

  assert.throws(
    () =>
      validateCore2TargetEnv({
        DATABASE_URL_CORE_2:
          "postgresql://u:p@ep-prof-1.us-east-2.aws.neon.tech/hikari_profile",
        DATABASE_URL_PROFILE:
          "postgresql://u2:p2@ep-prof-1-pooler.us-east-2.aws.neon.tech/hikari_profile",
      }),
    /BLOQUEIO DE ISOLAMENTO.*DATABASE_URL_PROFILE/,
  );

  const ok = validateCore2TargetEnv({
    DATABASE_URL_CORE_2:
      "postgresql://u:p@ep-core2.us-east-2.aws.neon.tech/hikari_core_2",
    DATABASE_URL:
      "postgresql://u:p@ep-core1.us-east-2.aws.neon.tech/hikari_core",
  });
  assert.equal(ok.databaseName, "hikari_core_2");
});

test("default bootstrap applies only selective migrations/core2 without catalog_anime and is idempotent", async () => {
  const pg = new PGlite({ extensions: { pg_trgm } });
  await pg.waitReady;
  try {
    const client = createPgClientAdapter(pg);

    const checkBefore = await runBootstrapCore2({
      argv: ["--check"],
      clientOverride: client,
      logger: noopLogger,
    });
    assert.equal(checkBefore.existingTableCount, 0);
    assert.deepEqual(checkBefore.pendingMigrations, [
      "0001_auth.sql",
      "0002_calendar_schedule.sql",
      "0003_recent_episodes_minimal.sql",
    ]);
    assert.ok(checkBefore.missingByGroup.auth.includes("user"));
    assert.ok(checkBefore.missingByGroup.calendar.includes("catalog_airing_schedule"));
    assert.ok(checkBefore.missingByGroup.calendar.includes("catalog_weekly_recurrence"));
    assert.ok(checkBefore.missingByGroup.calendar.includes("admin_settings"));
    assert.ok(checkBefore.missingByGroup.recent_episodes.includes("catalog_episode"));

    const applyFirst = await runBootstrapCore2({
      argv: ["--apply", "--confirm-target=DATABASE_URL_CORE_2"],
      clientOverride: client,
      logger: noopLogger,
    });
    assert.deepEqual(applyFirst.missingByGroup, {});
    assert.deepEqual(applyFirst.appliedNow, [
      "0001_auth.sql",
      "0002_calendar_schedule.sql",
      "0003_recent_episodes_minimal.sql",
    ]);
    assert.equal(applyFirst.counts.user, "0");
    assert.equal(applyFirst.counts.catalog_airing_schedule, "0");
    assert.equal(applyFirst.counts.catalog_weekly_recurrence, "0");
    assert.equal(applyFirst.counts.admin_settings, "0");
    assert.equal(applyFirst.counts.catalog_episode, "0");

    // Ensure catalog_anime and legacy tables are NOT created in CORE 2
    const tables = await pg.query(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name;`,
    );
    const names = new Set(tables.rows.map((r) => r.table_name));
    assert.equal(names.has("catalog_anime"), false);
    assert.equal(names.has("catalog_season"), false);
    assert.equal(names.has("episode_sources"), false);
    assert.equal(names.has("profile"), false);
    assert.equal(names.has(CORE2_MIGRATIONS_TABLE), true);

    // Re-running --apply must be idempotent and preserve existing rows
    await pg.query(
      `INSERT INTO "user" ("id", "name", "email", "emailVerified") VALUES ($1, $2, $3, $4)`,
      ["u1", "Admin User", "admin@example.com", true],
    );
    const applySecond = await runBootstrapCore2({
      argv: ["--apply", "--confirm-target=DATABASE_URL_CORE_2"],
      clientOverride: client,
      logger: noopLogger,
    });
    assert.equal(applySecond.appliedNow.length, 0);
    assert.equal(applySecond.counts.user, "1");
  } finally {
    await pg.close();
  }
});

test("check and apply use the same selection without executing migration SQL", async () => {
  const checkClient = createSimulatedClient();
  const check = await runBootstrapCore2({
    argv: ["--check"],
    clientOverride: checkClient,
    logger: noopLogger,
  });

  const applyClient = createSimulatedClient();
  const apply = await runBootstrapCore2({
    argv: ["--apply", "--confirm-target=DATABASE_URL_CORE_2"],
    clientOverride: applyClient,
    logger: noopLogger,
  });

  assert.deepEqual(
    check.selectedMigrations,
    Object.keys(CORE2_MIGRATION_MANIFEST),
  );
  assert.deepEqual(apply.selectedMigrations, check.selectedMigrations);
  assert.deepEqual(apply.pendingMigrations, check.pendingMigrations);
  assert.deepEqual(apply.appliedNow, []);
  assert.ok(
    ![...checkClient.queries, ...applyClient.queries].some((query) =>
      query.includes("CREATE TABLE IF NOT EXISTS \"user\""),
    ),
  );
});

test("pending auth migration is rejected by the simulated client without execution", async () => {
  const client = createSimulatedClient({ appliedMigrations: [] });
  const authMigrationSql = await readFile(
    await resolveCore2MigrationPath("0001_auth.sql"),
    "utf8",
  );

  await assert.rejects(
    runBootstrapCore2({
      argv: ["--apply", "--confirm-target=DATABASE_URL_CORE_2"],
      clientOverride: client,
      logger: noopLogger,
    }),
    (error) => {
      assert.match(
        error.message,
        /Falha ao aplicar migration 0001_auth\.sql: Migration SQL is forbidden/,
      );
      assert.doesNotMatch(error.message, /connection|conexão/i);
      return true;
    },
  );

  assert.deepEqual(client.migrationSqlAttempts, [authMigrationSql]);
  assert.equal(client.migrationSqlExecuted, false);
  assert.ok(client.queries.includes("BEGIN"));
  assert.ok(client.queries.includes("ROLLBACK"));
  assert.ok(!client.queries.includes("COMMIT"));
});

test("runBootstrapCore2 rejects unapproved migrations before issuing any database query", async () => {
  const queries = [];
  const client = {
    async query(text) {
      queries.push(text);
      throw new Error("The simulated client should not be queried.");
    },
  };

  await assert.rejects(
    runBootstrapCore2({
      argv: [
        "--apply",
        "--confirm-target=DATABASE_URL_CORE_2",
        "--migrations=0027_catalog_episodes.sql",
      ],
      clientOverride: client,
      logger: noopLogger,
    }),
    /fora da allowlist/,
  );
  assert.deepEqual(queries, []);
});

test("validate-core2.yml workflow enforces read-only default, double confirmation, and strict isolation", async () => {
  const workflowPath = new URL("../.github/workflows/validate-core2.yml", import.meta.url);
  const content = await readFile(workflowPath, "utf8");

  // Default read-only mode and explicit second confirmation
  assert.match(content, /default:\s*check/);
  assert.match(content, /confirm_apply:/);
  assert.match(content, /permissions:\s*\n\s*contents:\s*read/);
  assert.match(content, /node --test scripts\/bootstrap-core2\.test\.mjs/);
  assert.match(content, /npm ci/);
  assert.match(content, /node scripts\/bootstrap-core2\.mjs --check/);
  assert.match(
    content,
    /node scripts\/bootstrap-core2\.mjs --apply --confirm-target=DATABASE_URL_CORE_2/,
  );
  assert.match(content, /"\$WORKFLOW_MODE"\s*!=\s*"apply"/);
  assert.match(content, /"\$CONFIRM_APPLY"\s*!=\s*"true"/);
  assert.match(
    content,
    /if:\s*needs\.validate-and-test\.result == 'success' && \\(inputs\.mode == 'check' \\|\\| github\.event_name == 'push'\\)/,
  );
  assert.match(
    content,
    /if:\s*needs\.validate-and-test\.result == 'success' && inputs\.mode == 'apply' && inputs\.confirm_apply == 'true'/,
  );

  // Only DATABASE_URL_CORE_2 secret may be referenced, and validate-and-test never receives it
  const secretRefs = [...content.matchAll(/secrets\.([A-Z0-9_]+)/g)].map((m) => m[1]);
  assert.ok(secretRefs.length > 0);
  assert.ok(
    secretRefs.every((name) => name === "DATABASE_URL_CORE_2"),
    `Unexpected secrets referenced: ${secretRefs.join(", ")}`,
  );
  const validateJobSection = content.split("\n  check:")[0];
  assert.equal(validateJobSection.includes("secrets."), false);

  // Forbidden scripts, flags, and services must never appear
  assert.equal(content.includes("migrate-core-to-core2"), false);
  assert.equal(content.includes("import-recent-episodes-to-core2"), false);
  assert.equal(content.includes("anilist-sync"), false);
  assert.equal(/CORE2_[A-Z_]*ENABLED/.test(content), false);
  assert.equal(/UPSTASH_REDIS|TURSO_|DATABASE_URL_PROFILE|DATABASE_URL_SOCIAL|DATABASE_URL_COMMENTS|HIKARI_EPISODE_DATABASE_URL/.test(content), false);

  // Prevent GitHub Actions expression injection inside shell run blocks
  const runBlocks = [...content.matchAll(/run:\s*\|([\s\S]*?)(?=\n\s{6}-|\n\s{2}[a-z]|\s*$)/g)].map(
    (m) => m[1],
  );
  for (const block of runBlocks) {
    assert.equal(block.includes("${{"), false, "GitHub expression found directly in run block");
  }
});

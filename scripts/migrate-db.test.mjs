import assert from "node:assert/strict";
import fs from "node:fs";
import path, { join } from "node:path";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import {
  DATABASE_TARGETS,
  listDatabaseTargets,
  resolveDatabaseTarget,
} from "./db-targets.mjs";
import { parseMigrateDbArgs, runMigrateDbCli } from "./migrate-db.mjs";
import { getDatabaseUrlHash, runTargetMigrations } from "./migrate-runner.mjs";

function noopLogger() {
  return {
    log: () => {},
    error: () => {},
  };
}

function createPglitePoolFactory(pg) {
  let activeLock = false;
  return () => ({
    connect: async () => ({
      query: async (sqlText, params = []) => {
        if (typeof sqlText === "string" && sqlText.includes("pg_try_advisory_lock")) {
          if (activeLock) {
            return { rows: [{ acquired: false }] };
          }
          activeLock = true;
          return { rows: [{ acquired: true }] };
        }
        if (typeof sqlText === "string" && sqlText.includes("pg_advisory_unlock")) {
          activeLock = false;
          return { rows: [] };
        }
        if (params && params.length > 0) {
          return pg.query(sqlText, params);
        }
        // PGlite.exec supports multi-statement DDL migration files cleanly
        if (
          typeof sqlText === "string" &&
          /^(BEGIN|COMMIT|ROLLBACK)$/i.test(sqlText.trim())
        ) {
          return pg.query(sqlText);
        }
        if (
          typeof sqlText === "string" &&
          sqlText.includes(";") &&
          !sqlText.trim().toUpperCase().startsWith("SELECT")
        ) {
          await pg.exec(sqlText);
          return { rows: [] };
        }
        return pg.query(sqlText);
      },
      release: () => {},
    }),
    end: async () => {},
  });
}

describe("Centralized Multi-DB Targets & Parameterized Migrator", () => {
  it("preserves exact CORE/SOCIAL/COMMENTS targets and advisory lock IDs", () => {
    assert.equal(DATABASE_TARGETS.core.envVar, "DATABASE_URL");
    assert.equal(DATABASE_TARGETS.core.advisoryLockId, "884192038471");
    assert.equal(DATABASE_TARGETS.core.migrationsTable, "_migrations");

    assert.equal(DATABASE_TARGETS.social.envVar, "DATABASE_URL_SOCIAL");
    assert.equal(DATABASE_TARGETS.social.advisoryLockId, "884192038472");
    assert.equal(DATABASE_TARGETS.social.migrationsTable, "_social_migrations");

    assert.equal(DATABASE_TARGETS.comments.envVar, "DATABASE_URL_COMMENTS");
    assert.equal(DATABASE_TARGETS.comments.advisoryLockId, "884192038473");
    assert.equal(DATABASE_TARGETS.comments.migrationsTable, "_comments_migrations");

    assert.equal(DATABASE_TARGETS.profile.envVar, "DATABASE_URL_PROFILE");
    assert.equal(DATABASE_TARGETS.profile.advisoryLockId, "884192038474");
    assert.equal(DATABASE_TARGETS.profile.migrationsTable, "_profile_migrations");

    assert.equal(listDatabaseTargets().length, 4);
    assert.equal(resolveDatabaseTarget("COMMENTS").id, "comments");
    assert.equal(resolveDatabaseTarget("PROFILE").id, "profile");
    assert.throws(() => resolveDatabaseTarget("analytics"), /Unknown database target/);
  });

  it("parses CLI args strictly for target and mode", () => {
    assert.deepEqual(parseMigrateDbArgs(["--target", "comments"]), {
      target: "comments",
      mode: "apply",
    });
    assert.deepEqual(parseMigrateDbArgs(["--target=social", "--status"]), {
      target: "social",
      mode: "status",
    });
    assert.deepEqual(parseMigrateDbArgs(["--target", "all", "--check"]), {
      target: "all",
      mode: "check",
    });

    assert.throws(() => parseMigrateDbArgs([]), /--target/);
    assert.throws(() => parseMigrateDbArgs(["--target"]), /Missing value/);
    assert.throws(() => parseMigrateDbArgs(["--target", "core", "--bogus"]), /Unknown argument/);
  });

  it("never falls back to DATABASE_URL when DATABASE_URL_SOCIAL or DATABASE_URL_COMMENTS is missing", async () => {
    const fakeEnv = {
      DATABASE_URL: "postgres://core-user:secret@core.neon.tech/core",
      DATABASE_URL_SOCIAL: "",
      DATABASE_URL_COMMENTS: "",
    };

    await assert.rejects(
      runTargetMigrations({
        targetId: "comments",
        mode: "apply",
        envObj: fakeEnv,
        logger: noopLogger(),
      }),
      /DATABASE_URL_COMMENTS is required/,
    );

    await assert.rejects(
      runTargetMigrations({
        targetId: "social",
        mode: "status",
        envObj: fakeEnv,
        logger: noopLogger(),
      }),
      /DATABASE_URL_SOCIAL is required/,
    );

    await assert.rejects(
      runMigrateDbCli({
        argv: ["--target", "comments", "--check"],
        envObj: fakeEnv,
        logger: noopLogger(),
      }),
      /DATABASE_URL_COMMENTS is required/,
    );

    const hash = getDatabaseUrlHash(fakeEnv.DATABASE_URL, "DATABASE_URL");
    assert.equal(hash.length, 12);
    assert.equal(hash.includes("secret"), false);
  });

  it("validates comments migrations have zero cross-DB user FKs while keeping intra-DB parent/comment FKs", () => {
    const dir = path.join(process.cwd(), "migrations", "comments");
    const files = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".sql"))
      .sort();

    assert.deepEqual(files, [
      "0001_comments_base.sql",
      "0002_comment_likes_dislikes.sql",
      "0003_comment_reports.sql",
      "0004_comment_typing.sql",
    ]);

    const combined = files
      .map((f) => fs.readFileSync(path.join(dir, f), "utf8"))
      .join("\n");

    assert.equal(/REFERENCES\s+"user"/i.test(combined), false);
    assert.equal(/REFERENCES\s+"comment"\s*\("id"\)/i.test(combined), true);
  });

  it("applies migrations/comments/*.sql cleanly in PGlite with idempotent status and check", async () => {
    const pg = new PGlite();
    try {
      const createPool = createPglitePoolFactory(pg);

      // Before applying: --check fails cleanly without creating _comments_migrations
      await assert.rejects(
        runTargetMigrations({
          targetId: "comments",
          databaseUrl: "postgres://u:p@comments.neon.tech/comments",
          mode: "check",
          createPool,
          logger: noopLogger(),
        }),
        /schema out of date for COMMENTS: 4 pending migration/,
      );

      // Apply all 4 comments migrations
      const applyRes = await runTargetMigrations({
        targetId: "comments",
        databaseUrl: "postgres://u:p@comments.neon.tech/comments",
        mode: "apply",
        createPool,
        logger: noopLogger(),
      });
      assert.equal(applyRes.appliedCount, 4);
      assert.deepEqual(applyRes.pending, [
        "0001_comments_base.sql",
        "0002_comment_likes_dislikes.sql",
        "0003_comment_reports.sql",
        "0004_comment_typing.sql",
      ]);

      // Status reports 4 applied and 0 pending
      const statusRes = await runTargetMigrations({
        targetId: "comments",
        databaseUrl: "postgres://u:p@comments.neon.tech/comments",
        mode: "status",
        createPool,
        logger: noopLogger(),
      });
      assert.equal(statusRes.applied.length, 4);
      assert.deepEqual(statusRes.pending, []);

      // Check passes when up to date
      const checkRes = await runTargetMigrations({
        targetId: "comments",
        databaseUrl: "postgres://u:p@comments.neon.tech/comments",
        mode: "check",
        createPool,
        logger: noopLogger(),
      });
      assert.equal(checkRes.pending.length, 0);

      // Idempotent second apply
      const secondApply = await runTargetMigrations({
        targetId: "comments",
        databaseUrl: "postgres://u:p@comments.neon.tech/comments",
        mode: "apply",
        createPool,
        logger: noopLogger(),
      });
      assert.equal(secondApply.appliedCount, 0);

      // Verify all 4 separated tables exist
      const tables = await pg.query(
        `SELECT table_name FROM information_schema.tables
         WHERE table_schema = 'public' ORDER BY table_name;`,
      );
      const tableNames = tables.rows.map((r) => r.table_name);
      for (const expected of [
        "_comments_migrations",
        "comment",
        "comment_like",
        "comment_report",
        "comment_typing",
      ]) {
        assert.ok(tableNames.includes(expected), `Expected table ${expected}`);
      }
      assert.equal(tableNames.includes("user"), false);
    } finally {
      await pg.close();
    }
  });

  it("supports custom extensible future database targets without altering core runner", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "hikari-future-db-"));
    const pg = new PGlite();
    try {
      writeFileSync(
        join(tmpDir, "0001_audit.sql"),
        `CREATE TABLE IF NOT EXISTS "audit_event" ("id" text PRIMARY KEY, "createdAt" timestamptz DEFAULT now());`,
        "utf8",
      );

      const futureTarget = resolveDatabaseTarget("audit", {
        audit: {
          id: "audit",
          label: "AUDIT",
          envVar: "DATABASE_URL_AUDIT",
          migrationsDir: tmpDir,
          migrationsTable: "_audit_migrations",
          advisoryLockId: "884192038479",
          logPrefix: "[audit-migrate]",
        },
      });

      const res = await runTargetMigrations({
        targetOverride: futureTarget,
        envObj: {
          DATABASE_URL: "postgres://ignored/core",
          DATABASE_URL_AUDIT: "postgres://u:p@audit.neon.tech/audit",
        },
        mode: "apply",
        createPool: createPglitePoolFactory(pg),
        logger: noopLogger(),
      });
      assert.equal(res.target, "audit");
      assert.equal(res.appliedCount, 1);

      const tables = await pg.query(
        `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public';`,
      );
      assert.ok(tables.rows.some((r) => r.table_name === "audit_event"));
    } finally {
      await pg.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("applies migrations/profile/0001_profile_base.sql cleanly in PGlite with idempotent status and check and zero fallback to DATABASE_URL", async () => {
    const fakeEnv = {
      DATABASE_URL: "postgres://core-user:secret@core.neon.tech/core",
      DATABASE_URL_PROFILE: "",
    };
    await assert.rejects(
      runTargetMigrations({
        targetId: "profile",
        mode: "apply",
        envObj: fakeEnv,
        logger: noopLogger(),
      }),
      /DATABASE_URL_PROFILE is required/,
    );

    const pg = new PGlite();
    try {
      const createPool = createPglitePoolFactory(pg);

      await assert.rejects(
        runTargetMigrations({
          targetId: "profile",
          databaseUrl: "postgres://u:p@profile.neon.tech/profile",
          mode: "check",
          createPool,
          logger: noopLogger(),
        }),
        /schema out of date for PROFILE: 2 pending migration/,
      );

      const applyRes = await runTargetMigrations({
        targetId: "profile",
        databaseUrl: "postgres://u:p@profile.neon.tech/profile",
        mode: "apply",
        createPool,
        logger: noopLogger(),
      });
      assert.equal(applyRes.appliedCount, 2);
      assert.deepEqual(applyRes.pending, [
        "0001_profile_base.sql",
        "0002_profile_user_data.sql",
      ]);

      const statusRes = await runTargetMigrations({
        targetId: "profile",
        databaseUrl: "postgres://u:p@profile.neon.tech/profile",
        mode: "status",
        createPool,
        logger: noopLogger(),
      });
      assert.deepEqual(statusRes.applied, [
        "0001_profile_base.sql",
        "0002_profile_user_data.sql",
      ]);
      assert.deepEqual(statusRes.pending, []);

      const checkRes = await runTargetMigrations({
        targetId: "profile",
        databaseUrl: "postgres://u:p@profile.neon.tech/profile",
        mode: "check",
        createPool,
        logger: noopLogger(),
      });
      assert.equal(checkRes.pending.length, 0);

      const secondApply = await runTargetMigrations({
        targetId: "profile",
        databaseUrl: "postgres://u:p@profile.neon.tech/profile",
        mode: "apply",
        createPool,
        logger: noopLogger(),
      });
      assert.equal(secondApply.appliedCount, 0);

      const tables = await pg.query(
        `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name;`,
      );
      assert.deepEqual(
        tables.rows.map((r) => r.table_name),
        [
          "_profile_migrations",
          "profile",
          "user_anime_tracking",
          "user_custom_list",
          "user_custom_list_item",
          "user_episode_progress",
          "user_favorite",
          "user_watched_episode",
        ],
      );
    } finally {
      await pg.close();
    }
  });
});

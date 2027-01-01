#!/usr/bin/env node

/**
 * Strictly read-only remote validator for Hikari Neon PROFILE database.
 * - Uses exclusively `DATABASE_URL_PROFILE` (zero fallback to CORE/SOCIAL/COMMENTS).
 * - Never prints connection strings, credentials, passwords, or tokens.
 * - Executes only read-only metadata queries inside `BEGIN READ ONLY`.
 */

import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { pendingMigrations } from "./migration-plan.mjs";

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const PROFILE_MIGRATIONS_DIR = join(SCRIPTS_DIR, "..", "migrations", "profile");

export const EXPECTED_PROFILE_MIGRATIONS = [
  "0001_profile_base.sql",
  "0002_profile_user_data.sql",
];
export const EXPECTED_PROFILE_MIGRATION = EXPECTED_PROFILE_MIGRATIONS[0];

export const EXPECTED_PROFILE_DATA_TABLES = [
  "user_favorite",
  "user_anime_tracking",
  "user_custom_list",
  "user_custom_list_item",
  "user_episode_progress",
  "user_watched_episode",
];

export const EXPECTED_PRIVACY_COLUMNS = [
  "privacyLists",
  "privacyFavorites",
  "privacyHistory",
  "privacyComments",
  "privacyFollowers",
];

export const FORBIDDEN_NON_PROFILE_TABLES = [
  // Auth / CORE
  "user",
  "session",
  "account",
  "verification",
  "profile_report",
  "notification",
  "progress",
  "user_block_generations",
  "core_social_outbox_events",
  "_migrations",
  // Comments
  "comment",
  "comment_like",
  "comment_report",
  "comment_typing",
  "_comments_migrations",
  // Social
  "user_follow",
  "user_follow_request",
  "user_block",
  "social_epochs",
  "social_operations",
  "social_aggregate_versions",
  "social_ledger_events",
  "social_aggregate_manifests",
  "social_checkpoints",
  "social_block_fences",
  "social_outbox_events",
  "_social_migrations",
  // Catalog
  "catalog_anime",
  "catalog_season",
  "catalog_episode",
  "catalog_character",
  "catalog_studio",
  "catalog_company",
  "catalog_person",
  "anime_character",
  "character_voice_actor",
  "anime_studio",
  "anime_company",
  "anime_staff",
  "episode_sources",
];

export const EXPECTED_PROFILE_COLUMNS = [
  "userId",
  "nick",
  "displayName",
  "bio",
  "favorites",
  "avatarUrl",
  "bannerUrl",
  "accountType",
  "allowFollowers",
  "privacyLists",
  "privacyFavorites",
  "privacyHistory",
  "privacyComments",
  "privacyFollowers",
  "isVerified",
  "verifiedBlue",
  "badgeH",
  "badgeAdmin",
  "badgeNexus",
  "createdAt",
  "updatedAt",
];

const ALLOWED_READONLY_SQL = /^\s*(SELECT\b|BEGIN\s+READ\s+ONLY\s*;?\s*$|COMMIT\s*;?\s*$|ROLLBACK\s*;?\s*$)/i;
const FORBIDDEN_MUTATION_SQL = /\b(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|TRUNCATE|GRANT|REVOKE|COPY|VACUUM|REINDEX|MERGE|CALL)\b/i;

export function assertReadOnlySql(sqlText) {
  const clean = typeof sqlText === "string" ? sqlText.trim() : "";
  if (!clean || !ALLOWED_READONLY_SQL.test(clean) || FORBIDDEN_MUTATION_SQL.test(clean)) {
    throw new Error(`Read-only guard rejected SQL statement: ${clean.slice(0, 80)}`);
  }
}

export function sanitizeConnectionError(err) {
  const raw = err instanceof Error ? err.message : String(err ?? "Unknown error");
  return raw
    .replace(/(postgres(?:ql)?:\/\/[^:\s]+:)[^@\s]+(@)/gi, "$1***$2")
    .replace(/postgres(?:ql)?:\/\/[^\s]+/gi, "[REDACTED_POSTGRES_URL]")
    .slice(0, 240);
}

export function extractSafeDatabaseIdentity(databaseUrl) {
  const clean = typeof databaseUrl === "string" ? databaseUrl.trim() : "";
  if (!clean) {
    throw new Error(
      "DATABASE_URL_PROFILE is required — cannot validate Neon PROFILE database without DATABASE_URL_PROFILE (no fallback to CORE/SOCIAL/COMMENTS).",
    );
  }

  let parsed;
  try {
    parsed = new URL(clean);
  } catch (err) {
    throw new Error(
      "DATABASE_URL_PROFILE is not a valid PostgreSQL connection URL.",
      { cause: err },
    );
  }

  const hostname = parsed.hostname || "unknown-host";
  const port = parsed.port || "5432";
  const pathDatabase = parsed.pathname.replace(/^\/+/, "") || "unknown-db";
  const sslMode = parsed.searchParams.get("sslmode") || "unspecified";

  const urlHash = createHash("sha256").update(clean).digest("hex").slice(0, 12);
  const neonEndpointId = hostname.split(".")[0] || hostname;
  const isNeonHost = hostname.endsWith(".neon.tech");

  return {
    urlHash,
    hostname,
    neonEndpointId,
    isNeonHost,
    port,
    pathDatabase,
    sslMode,
  };
}

export function readRequiredProfileDatabaseUrl(envObj = process.env) {
  const raw = envObj?.DATABASE_URL_PROFILE;
  const clean = typeof raw === "string" ? raw.trim() : "";
  if (!clean) {
    throw new Error(
      "DATABASE_URL_PROFILE secret/env var is missing or empty — aborting read-only validation without fallback.",
    );
  }
  return clean;
}

export async function readLocalProfileMigrationFiles(
  migrationsDir = PROFILE_MIGRATIONS_DIR,
) {
  const entries = await readdir(migrationsDir, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".sql"))
    .map((entry) => entry.name)
    .sort();
}

export function verifyPreApplyProfileState({
  identity,
  metadata,
  localMigrationFiles = [],
  expectedDatabaseName = "neondb",
  requireNeonHost = true,
} = {}) {
  const errors = [];

  if (requireNeonHost && !identity?.isNeonHost) {
    errors.push(
      `Host "${identity?.hostname ?? "unknown"}" is not a Neon endpoint (*.neon.tech).`,
    );
  }
  if (expectedDatabaseName && identity?.databaseName !== expectedDatabaseName) {
    errors.push(
      `Target database must be "${expectedDatabaseName}", got "${identity?.databaseName ?? "unknown"}".`,
    );
  }
  const appliedNames = (metadata?.appliedMigrations ?? []).map((m) => m.name);
  const expectedApplied = [EXPECTED_PROFILE_MIGRATIONS[0]];
  if (
    appliedNames.length !== expectedApplied.length ||
    expectedApplied.some((name) => !appliedNames.includes(name))
  ) {
    errors.push(
      `Expected only the PROFILE base migration [${expectedApplied.join(", ")}] to be applied, got [${appliedNames.join(", ")}].`,
    );
  }

  const pending = pendingMigrations(localMigrationFiles, appliedNames).map(
    (m) => m.name,
  );
  const expectedPending = [EXPECTED_PROFILE_MIGRATIONS[1]];
  if (
    pending.length !== expectedPending.length ||
    expectedPending.some((name) => !pending.includes(name))
  ) {
    errors.push(
      `Expected only PROFILE migration [${expectedPending.join(", ")}] to be pending, got [${pending.join(", ")}].`,
    );
  }

  if (!metadata?.profileTableExists || !metadata?.migrationsTableExists) {
    errors.push('PROFILE base schema is incomplete: "profile" and "_profile_migrations" must exist.');
  }
  if (metadata?.columnCount !== EXPECTED_PROFILE_COLUMNS.length) {
    errors.push(
      `Expected ${EXPECTED_PROFILE_COLUMNS.length} columns on existing "profile", found ${metadata?.columnCount ?? 0}.`,
    );
  }
  if ((metadata?.missingExpectedColumns?.length ?? 0) > 0) {
    errors.push(`Existing PROFILE base schema is missing columns: ${metadata.missingExpectedColumns.join(", ")}.`);
  }
  if (metadata?.hasForbiddenRoleColumn) {
    errors.push('Forbidden column "role" found on existing PROFILE table.');
  }
  if ((metadata?.primaryKeyColumns ?? []).join(",") !== "userId") {
    errors.push('Existing PROFILE table must have only the "userId" primary key.');
  }
  if (!metadata?.nickUniqueIndexExists || !metadata?.nickUniqueIndexValid) {
    errors.push('Existing PROFILE table is missing its valid partial unique nick index.');
  }
  if (!metadata?.accountTypeCheckValid || (metadata?.missingPrivacyChecks?.length ?? 0) > 0) {
    errors.push('Existing PROFILE table is missing required account/privacy CHECK constraints.');
  }
  if ((metadata?.foreignKeyCount ?? 0) > 0) {
    errors.push('Existing PROFILE table has unexpected foreign keys.');
  }
  if ((metadata?.forbiddenTablesFound?.length ?? 0) > 0) {
    errors.push(
      `Forbidden non-PROFILE tables detected: ${metadata.forbiddenTablesFound.join(", ")}.`,
    );
  }
  if ((metadata?.unexpectedTables?.length ?? 0) > 0) {
    errors.push(
      `Unexpected tables detected before apply: ${metadata.unexpectedTables.join(", ")}.`,
    );
  }

  if (errors.length > 0) {
    throw new Error(`Pre-apply validation failed: ${errors.join(" ")}`);
  }

  return {
    ok: true,
    pendingMigrations: pending,
  };
}

export function verifyPostApplyProfileState({
  identity,
  metadata,
  localMigrationFiles = [],
  expectedDatabaseName = "neondb",
  requireNeonHost = true,
} = {}) {
  const errors = [];

  if (requireNeonHost && !identity?.isNeonHost) {
    errors.push(
      `Host "${identity?.hostname ?? "unknown"}" is not a Neon endpoint (*.neon.tech).`,
    );
  }
  if (expectedDatabaseName && identity?.databaseName !== expectedDatabaseName) {
    errors.push(
      `Target database must be "${expectedDatabaseName}", got "${identity?.databaseName ?? "unknown"}".`,
    );
  }
  if (!metadata?.migrationsTableExists) {
    errors.push('Table "_profile_migrations" does not exist.');
  }

  const appliedNames = (metadata?.appliedMigrations ?? []).map((m) => m.name);
  for (const migration of EXPECTED_PROFILE_MIGRATIONS) {
    if (!appliedNames.includes(migration)) {
      errors.push(`Migration "${migration}" is not registered in "_profile_migrations".`);
    }
  }
  const pending = pendingMigrations(localMigrationFiles, appliedNames).map(
    (m) => m.name,
  );
  if (pending.length > 0) {
    errors.push(`Pending migrations remain after apply: ${pending.join(", ")}.`);
  }

  if (!metadata?.profileTableExists) {
    errors.push('Table "profile" does not exist after migration.');
  }
  const missingDataTables = EXPECTED_PROFILE_DATA_TABLES.filter(
    (table) => !metadata?.publicTables?.includes(table),
  );
  if (missingDataTables.length > 0) {
    errors.push(`Missing PROFILE user-data tables: ${missingDataTables.join(", ")}.`);
  }
  if (metadata?.columnCount !== EXPECTED_PROFILE_COLUMNS.length) {
    errors.push(
      `Expected ${EXPECTED_PROFILE_COLUMNS.length} columns on "profile", found ${metadata?.columnCount ?? 0}.`,
    );
  }
  if ((metadata?.missingExpectedColumns?.length ?? 0) > 0) {
    errors.push(
      `Missing expected columns: ${metadata.missingExpectedColumns.join(", ")}.`,
    );
  }
  if (metadata?.hasForbiddenRoleColumn) {
    errors.push('Forbidden column "role" found on "profile".');
  }

  const pk = metadata?.primaryKeyColumns ?? [];
  if (pk.length !== 1 || pk[0] !== "userId") {
    errors.push(`Expected primary key on ("userId"), got [${pk.join(", ")}].`);
  }

  if (!metadata?.nickUniqueIndexExists || !metadata?.nickUniqueIndexValid) {
    errors.push(
      'Partial unique index "profile_nick_unique_idx" on lower("nick") WHERE "nick" IS NOT NULL is missing or invalid.',
    );
  }
  if (!metadata?.accountTypeCheckValid) {
    errors.push('CHECK constraint for "accountType" (\'public\', \'private\') is missing or invalid.');
  }
  if ((metadata?.missingPrivacyChecks?.length ?? 0) > 0) {
    errors.push(
      `Missing or invalid privacy CHECK constraint(s): ${metadata.missingPrivacyChecks.join(", ")}.`,
    );
  }
  if ((metadata?.foreignKeyCount ?? 0) > 0) {
    errors.push(
      `Unexpected foreign keys on "profile": ${(metadata.foreignKeys ?? []).map((fk) => `${fk.constraintName}->${fk.referencedTable}`).join(", ")}.`,
    );
  }
  if ((metadata?.forbiddenTablesFound?.length ?? 0) > 0) {
    errors.push(
      `Forbidden auth/comments/social/catalog/CORE tables detected: ${metadata.forbiddenTablesFound.join(", ")}.`,
    );
  }
  if ((metadata?.unexpectedTables?.length ?? 0) > 0) {
    errors.push(
      `Unexpected tables detected in public schema: ${metadata.unexpectedTables.join(", ")}.`,
    );
  }

  if (errors.length > 0) {
    throw new Error(`Post-apply validation failed: ${errors.join(" ")}`);
  }

  return {
    ok: true,
    appliedMigrations: appliedNames,
  };
}

export async function runReadOnlyProfileValidation({
  envObj = process.env,
  databaseUrl,
  mode = "all",
  migrationsDir = PROFILE_MIGRATIONS_DIR,
  expectedDatabaseName = "neondb",
  requireNeonHost = true,
  createPool,
  logger = console,
} = {}) {
  const resolvedUrl =
    databaseUrl !== undefined ? String(databaseUrl).trim() : readRequiredProfileDatabaseUrl(envObj);
  if (!resolvedUrl) {
    throw new Error(
      "DATABASE_URL_PROFILE secret/env var is missing or empty — aborting read-only validation without fallback.",
    );
  }

  const identityMeta = extractSafeDatabaseIdentity(resolvedUrl);

  const pool =
    typeof createPool === "function"
      ? createPool(resolvedUrl)
      : new pg.Pool({
          connectionString: resolvedUrl,
          max: 1,
          connectionTimeoutMillis: 10000,
        });

  const client = await pool.connect();
  const safeQuery = async (sqlText, params = []) => {
    assertReadOnlySql(sqlText);
    return client.query(sqlText, params);
  };

  let inTx = false;
  try {
    await safeQuery("BEGIN READ ONLY");
    inTx = true;

    const dbInfoRes = await safeQuery(
      `SELECT
         current_database() AS database_name,
         current_schema() AS schema_name,
         version() AS postgres_version,
         pg_is_in_recovery() AS is_replica;`,
    );
    const dbRow = dbInfoRes.rows[0] ?? {};

    const identity = {
      ...identityMeta,
      databaseName: dbRow.database_name ?? identityMeta.pathDatabase,
      schemaName: dbRow.schema_name ?? "public",
      postgresVersion:
        typeof dbRow.postgres_version === "string"
          ? dbRow.postgres_version.split(" on ")[0]
          : "unknown",
      isReplica: Boolean(dbRow.is_replica),
    };

    if (mode === "identity") {
      await safeQuery("COMMIT");
      inTx = false;
      logger.log("[profile-validate] Safe Neon PROFILE identity:", JSON.stringify(identity));
      return { ok: true, mode, identity, metadata: null };
    }

    const tablesRes = await safeQuery(
      `SELECT table_name
       FROM information_schema.tables
       WHERE table_schema = 'public'
       ORDER BY table_name;`,
    );
    const publicTables = tablesRes.rows.map((r) => r.table_name);
    const profileTableExists = publicTables.includes("profile");
    const migrationsTableExists = publicTables.includes("_profile_migrations");

    let appliedMigrations = [];
    if (migrationsTableExists) {
      const migRes = await safeQuery(
        `SELECT name, applied_at
         FROM "_profile_migrations"
         ORDER BY name;`,
      );
      appliedMigrations = migRes.rows.map((r) => ({
        name: r.name,
        appliedAt: r.applied_at,
      }));
    }

    let columns = [];
    let primaryKeyColumns = [];
    let foreignKeys = [];
    let checkConstraints = [];
    let indexes = [];

    if (profileTableExists) {
      const colsRes = await safeQuery(
        `SELECT column_name, data_type, is_nullable, column_default
         FROM information_schema.columns
         WHERE table_schema = 'public'
           AND table_name = 'profile'
         ORDER BY ordinal_position;`,
      );
      columns = colsRes.rows.map((r) => ({
        name: r.column_name,
        dataType: r.data_type,
        nullable: r.is_nullable === "YES",
        defaultValue: r.column_default ?? null,
      }));

      const pkRes = await safeQuery(
        `SELECT kcu.column_name
         FROM information_schema.table_constraints tc
         JOIN information_schema.key_column_usage kcu
           ON tc.constraint_name = kcu.constraint_name
          AND tc.table_schema = kcu.table_schema
         WHERE tc.table_schema = 'public'
           AND tc.table_name = 'profile'
           AND tc.constraint_type = 'PRIMARY KEY'
         ORDER BY kcu.ordinal_position;`,
      );
      primaryKeyColumns = pkRes.rows.map((r) => r.column_name);

      const fkRes = await safeQuery(
        `SELECT tc.constraint_name, kcu.column_name, ccu.table_name AS referenced_table
         FROM information_schema.table_constraints tc
         JOIN information_schema.key_column_usage kcu
           ON tc.constraint_name = kcu.constraint_name
          AND tc.table_schema = kcu.table_schema
         JOIN information_schema.constraint_column_usage ccu
           ON ccu.constraint_name = tc.constraint_name
          AND ccu.table_schema = tc.table_schema
         WHERE tc.table_schema = 'public'
           AND tc.table_name = 'profile'
           AND tc.constraint_type = 'FOREIGN KEY'
         ORDER BY tc.constraint_name;`,
      );
      foreignKeys = fkRes.rows.map((r) => ({
        constraintName: r.constraint_name,
        columnName: r.column_name,
        referencedTable: r.referenced_table,
      }));

      const chkRes = await safeQuery(
        `SELECT tc.constraint_name, cc.check_clause
         FROM information_schema.table_constraints tc
         JOIN information_schema.check_constraints cc
           ON tc.constraint_name = cc.constraint_name
          AND tc.constraint_schema = cc.constraint_schema
         WHERE tc.table_schema = 'public'
           AND tc.table_name = 'profile'
           AND tc.constraint_type = 'CHECK'
           AND tc.constraint_name NOT LIKE '%_not_null'
         ORDER BY tc.constraint_name;`,
      );
      checkConstraints = chkRes.rows.map((r) => ({
        constraintName: r.constraint_name,
        clause: r.check_clause,
      }));

      const idxRes = await safeQuery(
        `SELECT indexname, indexdef
         FROM pg_indexes
         WHERE schemaname = 'public'
           AND tablename = 'profile'
         ORDER BY indexname;`,
      );
      indexes = idxRes.rows.map((r) => ({
        name: r.indexname,
        definition: r.indexdef,
      }));
    }

    await safeQuery("COMMIT");
    inTx = false;

    const columnNames = columns.map((c) => c.name);
    const missingExpectedColumns = EXPECTED_PROFILE_COLUMNS.filter(
      (col) => !columnNames.includes(col),
    );
    const hasForbiddenRoleColumn = columnNames.includes("role");
    const hasCoreTables = publicTables.some((t) =>
      FORBIDDEN_NON_PROFILE_TABLES.includes(t),
    );
    const forbiddenTablesFound = publicTables.filter((t) =>
      FORBIDDEN_NON_PROFILE_TABLES.includes(t),
    );
    const allowedProfileTables = new Set([
      "profile",
      "_profile_migrations",
      ...EXPECTED_PROFILE_DATA_TABLES,
    ]);
    const unexpectedTables = publicTables.filter((t) => !allowedProfileTables.has(t));
    const nickUniqueIndex = indexes.find((idx) => idx.name === "profile_nick_unique_idx");
    const nickUniqueIndexValid = Boolean(
      nickUniqueIndex &&
        /unique index/i.test(nickUniqueIndex.definition) &&
        /lower\((?:"?nick"?)\)/i.test(nickUniqueIndex.definition) &&
        /where\s*\(?\s*"?nick"?\s+is\s+not\s+null\s*\)?/i.test(nickUniqueIndex.definition),
    );

    const accountTypeCheckValid = checkConstraints.some(
      (chk) =>
        /accountType/i.test(chk.clause) &&
        /'public'/i.test(chk.clause) &&
        /'private'/i.test(chk.clause) &&
        !/'followers'/i.test(chk.clause),
    );
    const missingPrivacyChecks = EXPECTED_PRIVACY_COLUMNS.filter(
      (col) =>
        !checkConstraints.some(
          (chk) =>
            new RegExp(`"?${col}"?`, "i").test(chk.clause) &&
            /'public'/i.test(chk.clause) &&
            /'followers'/i.test(chk.clause) &&
            /'private'/i.test(chk.clause),
        ),
    );

    const metadata = {
      publicTables,
      profileTableExists,
      migrationsTableExists,
      appliedMigrations,
      columnCount: columns.length,
      columns,
      missingExpectedColumns: profileTableExists ? missingExpectedColumns : EXPECTED_PROFILE_COLUMNS,
      hasForbiddenRoleColumn,
      hasCoreTables,
      forbiddenTablesFound,
      unexpectedTables,
      primaryKeyColumns,
      foreignKeyCount: foreignKeys.length,
      foreignKeys,
      checkConstraintsCount: checkConstraints.length,
      checkConstraints,
      accountTypeCheckValid,
      missingPrivacyChecks,
      indexes,
      nickUniqueIndexExists: Boolean(nickUniqueIndex),
      nickUniqueIndexValid,
    };

    logger.log("[profile-validate] Safe Neon PROFILE identity:", JSON.stringify(identity));
    logger.log("[profile-validate] Read-only metadata inspection:", JSON.stringify(metadata, null, 2));

    if (mode === "pre-apply") {
      const localMigrationFiles = await readLocalProfileMigrationFiles(migrationsDir);
      const preCheck = verifyPreApplyProfileState({
        identity,
        metadata,
        localMigrationFiles,
        expectedDatabaseName,
        requireNeonHost,
      });
      logger.log(
        "[profile-validate] Pre-apply validation passed:",
        JSON.stringify(preCheck),
      );
    } else if (mode === "post-apply") {
      const localMigrationFiles = await readLocalProfileMigrationFiles(migrationsDir);
      const postCheck = verifyPostApplyProfileState({
        identity,
        metadata,
        localMigrationFiles,
        expectedDatabaseName,
        requireNeonHost,
      });
      logger.log(
        "[profile-validate] Post-apply validation passed:",
        JSON.stringify(postCheck),
      );
    }

    return {
      ok: true,
      mode,
      identity,
      metadata,
    };
  } catch (err) {
    if (inTx) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // ignore rollback errors
      }
    }
    throw new Error(sanitizeConnectionError(err), { cause: err });
  } finally {
    try {
      client.release();
    } catch {
      // ignore
    }
    try {
      await pool.end();
    } catch {
      // ignore
    }
  }
}

function isMainModule(moduleUrl) {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === fileURLToPath(moduleUrl);
  } catch {
    return false;
  }
}

if (isMainModule(import.meta.url)) {
  const modeArg = process.argv.includes("--identity-only")
    ? "identity"
    : process.argv.includes("--metadata-only")
      ? "metadata"
      : process.argv.includes("--pre-apply-check")
        ? "pre-apply"
        : process.argv.includes("--post-apply-check")
          ? "post-apply"
          : "all";

  runReadOnlyProfileValidation({ mode: modeArg }).catch((err) => {
    console.error("[profile-validate] failed:", sanitizeConnectionError(err));
    process.exit(1);
  });
}

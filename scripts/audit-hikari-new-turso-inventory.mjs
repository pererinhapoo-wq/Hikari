#!/usr/bin/env node

import { createClient } from "@libsql/client/web";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const DATABASES = [
  {
    key: "hikari-catalog",
    url: "TURSO_CATALOG_PRIMARY_DATABASE_URL",
    token: "TURSO_CATALOG_PRIMARY_AUTH_TOKEN",
  },
  {
    key: "hikari-entities",
    url: "TURSO_ENTITIES_DATABASE_URL",
    token: "TURSO_ENTITIES_AUTH_TOKEN",
  },
  {
    key: "hikari-episodes",
    url: "TURSO_EPISODES_DATABASE_URL",
    token: "TURSO_EPISODES_AUTH_TOKEN",
  },
  {
    key: "hikari-public-read",
    url: "TURSO_PUBLIC_READ_DATABASE_URL",
    token: "TURSO_PUBLIC_READ_AUTH_TOKEN",
  },
];

export function assertReadOnlySql(sql) {
  if (
    typeof sql !== "string" ||
    !(
      /^\s*SELECT\b/i.test(sql) ||
      /^\s*PRAGMA\s+table_info\s*\(/i.test(sql)
    ) ||
    /\b(?:INSERT|UPDATE|DELETE|REPLACE|TRUNCATE|CREATE|ALTER|DROP|GRANT|REVOKE|VACUUM|ATTACH|DETACH)\b/i.test(sql) ||
    /;\s*\S/.test(sql)
  ) {
    throw new Error("Blocked non-read-only SQL.");
  }
  return sql;
}

function quoteIdentifier(value) {
  return '"' + String(value).replaceAll('"', '""') + '"';
}

async function query(client, sql) {
  const result = await client.execute({ sql: assertReadOnlySql(sql) });
  return result.rows.map((row) => ({ ...row }));
}

async function inspectDatabase(config) {
  const url = process.env[config.url]?.trim();
  const authToken = process.env[config.token]?.trim();
  if (!url || !authToken) {
    throw new Error("Missing required secret for " + config.key);
  }

  const client = createClient({ url, authToken });
  try {
    await query(client, "SELECT 1 AS connected");
    const objects = await query(
      client,
      "SELECT name, type, sql FROM sqlite_master WHERE type IN ('table', 'index', 'trigger') AND name NOT LIKE 'sqlite_%' ORDER BY type, name",
    );

    const tables = objects.filter((item) => item.type === "table");
    const indexes = objects.filter((item) => item.type === "index");
    const triggers = objects.filter((item) => item.type === "trigger");
    const tableReports = [];

    for (const table of tables) {
      const tableName = String(table.name);
      const countRows = await query(
        client,
        "SELECT COUNT(*) AS row_count FROM " + quoteIdentifier(tableName),
      );
      const columns = await query(
        client,
        "PRAGMA table_info(" + quoteIdentifier(tableName) + ")",
      );
      tableReports.push({
        name: tableName,
        rows: Number(countRows[0]?.row_count ?? 0),
        columns: columns.map((column) => ({
          name: String(column.name),
          type: String(column.type ?? ""),
          notNull: Number(column.notnull ?? 0) === 1,
          primaryKeyPosition: Number(column.pk ?? 0),
        })),
      });
    }

    return {
      database: config.key,
      connected: true,
      tables: tableReports,
      tableCount: tables.length,
      indexCount: indexes.length,
      triggerCount: triggers.length,
      totalRows: tableReports.reduce((sum, table) => sum + table.rows, 0),
    };
  } finally {
    await Promise.resolve(client.close()).catch(() => {});
  }
}

async function main() {
  const results = [];
  const failures = [];

  for (const database of DATABASES) {
    try {
      results.push(await inspectDatabase(database));
    } catch (error) {
      failures.push({
        database: database.key,
        error: error instanceof Error ? error.message : "Unknown error",
      });
    }
  }

  console.log(
    JSON.stringify(
      {
        audit: "hikari-new-turso-catalog-inventory",
        mode: "READ_ONLY",
        scope: DATABASES.map((database) => database.key),
        results,
        failures,
        note: "Only SELECT and PRAGMA table_info statements are executed. No legacy, admin, Neon, Redis, or Player database is accessed. No records or credentials are printed.",
      },
      null,
      2,
    ),
  );

  if (failures.length > 0) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(() => {
    console.error("New Turso inventory audit failed; sensitive details omitted.");
    process.exitCode = 1;
  });
}

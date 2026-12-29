import { createClient, type Client } from "@libsql/client/node";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import {
  closeFourDbTursoClients,
  openFourDbTursoClients,
  type FourDbTursoTargetConfig,
} from "../src/lib/kitsu-import/turso-remote-batch";
import { normalizeSqliteObjectSql } from "../src/lib/turso-catalog-config";
import type { FourDbLogicalName } from "../src/lib/kitsu-import/offline-four-db";

const DBS = [
  "hikari-catalog-principal",
  "hikari-entities",
  "hikari-episodes",
  "hikari-public-read",
] as const satisfies readonly FourDbLogicalName[];

const FILES: Record<FourDbLogicalName, string> = {
  "hikari-catalog-principal": "hikari-offline-staging/staging-catalog.sqlite",
  "hikari-entities": "hikari-offline-staging/staging-entities.sqlite",
  "hikari-episodes": "hikari-offline-staging/staging-episodes.sqlite",
  "hikari-public-read": "hikari-offline-staging/staging-public-read.sqlite",
};

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Credencial ausente: ${name}`);
  return value;
}

function schemaMap(rows: Array<Record<string, unknown>>) {
  return new Map(rows.map((row) => {
    const type = String(row.type ?? "");
    const name = String(row.name ?? "");
    return [`${type}:${name}`, {
      type,
      name,
      table: String(row.tbl_name ?? ""),
      sql: normalizeSqliteObjectSql(String(row.sql ?? "")),
    }] as const;
  }));
}

async function main() {
  const targets: FourDbTursoTargetConfig = {
    "hikari-catalog-principal": {
      url: required("TURSO_CATALOG_PRIMARY_DATABASE_URL"),
      authToken: required("TURSO_CATALOG_PRIMARY_AUTH_TOKEN"),
    },
    "hikari-entities": {
      url: required("TURSO_ENTITIES_DATABASE_URL"),
      authToken: required("TURSO_ENTITIES_AUTH_TOKEN"),
    },
    "hikari-episodes": {
      url: required("TURSO_EPISODES_DATABASE_URL"),
      authToken: required("TURSO_EPISODES_AUTH_TOKEN"),
    },
    "hikari-public-read": {
      url: required("TURSO_PUBLIC_READ_DATABASE_URL"),
      authToken: required("TURSO_PUBLIC_READ_AUTH_TOKEN"),
    },
  };

  const local = {} as Record<FourDbLogicalName, Client>;
  let remote: ReturnType<typeof openFourDbTursoClients> | undefined;
  const results: Array<Record<string, unknown>> = [];
  try {
    for (const db of DBS) {
      const path = resolve(FILES[db]);
      if (!existsSync(path)) throw new Error(`Staging SQLite ausente: ${path}`);
      local[db] = createClient({ url: `file:${path}` });
      const integrity = await local[db].execute("PRAGMA integrity_check");
      if (String(integrity.rows[0]?.integrity_check ?? "") !== "ok") {
        throw new Error(`Staging SQLite inválido: ${db}`);
      }
    }

    // Validates all four exact target identities before opening connections.
    remote = openFourDbTursoClients(targets);
    for (const db of DBS) {
      const query = "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY type, name";
      const [expectedResult, actualResult] = await Promise.all([
        local[db].execute(query),
        remote[db].execute(query),
      ]);
      const expected = schemaMap(expectedResult.rows as unknown as Array<Record<string, unknown>>);
      const actual = schemaMap(actualResult.rows as unknown as Array<Record<string, unknown>>);
      const missing: string[] = [];
      const unexpected: string[] = [];
      const changed: Array<Record<string, string>> = [];

      for (const [key, item] of expected) {
        const found = actual.get(key);
        if (!found) missing.push(`${item.type} ${item.name}`);
        else if (item.table !== found.table || item.sql !== found.sql) {
          changed.push({
            type: item.type,
            name: item.name,
            expectedTable: item.table,
            actualTable: found.table,
            expectedSql: item.sql.slice(0, 2000),
            actualSql: found.sql.slice(0, 2000),
          });
        }
      }
      for (const [key, item] of actual) {
        if (!expected.has(key)) unexpected.push(`${item.type} ${item.name}`);
      }
      results.push({
        database: db,
        expectedObjectCount: expected.size,
        actualObjectCount: actual.size,
        missing,
        unexpected,
        changed,
        compatible: missing.length === 0 && unexpected.length === 0 && changed.length === 0,
      });
    }
    const report = {
      mode: "SCHEMA_PREFLIGHT_ONLY",
      readOnly: true,
      writesAttempted: 0,
      ddlAttempted: 0,
      databasesChecked: results.length,
      compatible: results.every((item) => item.compatible === true),
      results,
    };
    process.stdout.write(`${JSON.stringify(report, null, 2)}\\n`);
    if (!report.compatible) process.exitCode = 2;
  } finally {
    await Promise.allSettled(Object.values(local).map((client) => client.close()));
    if (remote) await closeFourDbTursoClients(remote);
  }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\\n`);
  process.exitCode = 1;
});

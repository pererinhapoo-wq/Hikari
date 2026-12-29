import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient, type Client } from "@libsql/client/node";
import test from "node:test";
import type { FourDbLogicalName } from "../src/lib/kitsu-import/offline-four-db";
import { verifyRemoteReplacementSchemas } from "../src/lib/kitsu-import/offline-four-db-remote-import";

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
      /Schema remoto incompatível em hikari-catalog-principal.*trigger sample_ai.*ausentes/,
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

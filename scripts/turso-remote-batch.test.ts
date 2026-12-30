import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createClient } from "@libsql/client/node";
import {
  executeTursoBatchAtomically,
  reconcileTursoBatch,
  validateFourDbTursoTargets,
} from "../src/lib/kitsu-import/turso-remote-batch";
import { assertTursoUrlMatchesDatabase, normalizeTursoTargetUrl } from "../src/lib/kitsu-import/turso-target-identity";

const targetNames = [
  "hikari-catalog-principal",
  "hikari-entities",
  "hikari-episodes",
  "hikari-public-read",
] as const;

test("four Turso targets require four distinct explicit URLs and credentials", () => {
  const targets = Object.fromEntries(targetNames.map((name, index) => [
    name,
    { url: `libsql://${name}-org.turso.io`, authToken: `token-${index}` },
  ]));
  assert.doesNotThrow(() => validateFourDbTursoTargets(targets));
  assert.throws(() => validateFourDbTursoTargets({
    ...targets,
    "hikari-episodes": undefined,
  }), /Credenciais Turso ausentes/);
  assert.throws(() => validateFourDbTursoTargets({
    ...targets,
    "hikari-entities": { url: "file:/tmp/legacy.sqlite", authToken: "token" },
  }), /Protocolo Turso não permitido/);
  assert.throws(() => validateFourDbTursoTargets({
    ...targets,
    "hikari-entities": { url: "libsql://hikari-public-read-org.turso.io", authToken: "token" },
  }), /não identifica o banco esperado hikari-entities/);
  assert.equal(
    normalizeTursoTargetUrl("libsql://hikari-entities-org.turso.io/"),
    normalizeTursoTargetUrl("https://HIKARI-ENTITIES-ORG.TURSO.IO"),
  );
});

test("Turso identity accepts legacy and regional AWS endpoints for the exact database", () => {
  const regionalHosts = {
    "hikari-catalog-principal": "hikari-catalog-principal-hikari-catalog-principal.aws-sa-east-1.turso.io",
    "hikari-entities": "hikari-entities-hikari-entities.aws-sa-east-1.turso.io",
    "hikari-episodes": "hikari-episodes-hikari-episodes.aws-sa-east-1.turso.io",
    "hikari-public-read": "hikari-public-read-hikari-public-read.aws-sa-east-1.turso.io",
  } as const;

  for (const name of targetNames) {
    assert.doesNotThrow(() => assertTursoUrlMatchesDatabase(`libsql://${regionalHosts[name]}`, name));
    assert.doesNotThrow(() => assertTursoUrlMatchesDatabase(`libsql://${name}-org.turso.io`, name));
    if (name === "hikari-catalog-principal") {
      assert.doesNotThrow(() => assertTursoUrlMatchesDatabase(
        "libsql://hikari-catalog-principal-2-hikari-catalog-principal-2.aws-sa-east-1.turso.io",
        "hikari-catalog-principal-2",
      ));
      assert.doesNotThrow(() => assertTursoUrlMatchesDatabase(
        "libsql://hikari-catalog-principal-2-hikari-catalog-principal-2.edge.aws-sa-east-1.turso.io",
        "hikari-catalog-principal-2",
      ));
      assert.doesNotThrow(() => assertTursoUrlMatchesDatabase(
        "libsql://hikari-catalogo-principal-2-hikari-catalog-principal-2.aws-eu-west-1.turso.io",
        "hikari-catalog-principal-2",
      ));
    }
  }

  assert.throws(
    () => assertTursoUrlMatchesDatabase(
      "libsql://hikari-public-read-hikari-public-read.aws-sa-east-1.turso.io",
      "hikari-entities",
    ),
    /não identifica o banco esperado hikari-entities/,
  );
  assert.throws(
    () => assertTursoUrlMatchesDatabase(
      "libsql://hikari-entities-hikari-entities.not-a-region.turso.io",
      "hikari-entities",
    ),
    /não identifica o banco esperado hikari-entities/,
  );
  assert.throws(
    () => assertTursoUrlMatchesDatabase(
      "libsql://hikari-entities-hikari-entities.aws-sa-east-1.example.com",
      "hikari-entities",
    ),
    /não identifica o banco esperado hikari-entities/,
  );
});

test("atomic batch commits all statements or rolls back all statements locally", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hikari-remote-batch-test-"));
  const client = createClient({ url: `file:${join(dir, "test.sqlite")}` });
  try {
    await client.execute("CREATE TABLE items (id INTEGER PRIMARY KEY, value TEXT NOT NULL)");
    await executeTursoBatchAtomically(client, [
      { sql: "INSERT INTO items (id, value) VALUES (?, ?)", args: [1, "one"] },
      { sql: "INSERT INTO items (id, value) VALUES (?, ?)", args: [2, "two"] },
    ]);
    const committed = await client.execute("SELECT COUNT(*) AS count FROM items");
    assert.equal(Number(committed.rows[0]?.count), 2);

    await assert.rejects(() => executeTursoBatchAtomically(client, [
      { sql: "INSERT INTO items (id, value) VALUES (?, ?)", args: [3, "three"] },
      { sql: "INSERT INTO items (id, value) VALUES (?, ?)", args: [1, "duplicate"] },
    ]));
    const afterRollback = await client.execute("SELECT COUNT(*) AS count FROM items");
    assert.equal(Number(afterRollback.rows[0]?.count), 2);
  } finally {
    await client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});


test("remote batch reconciliation distinguishes committed, absent, partial and conflicting rows", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hikari-batch-reconcile-test-"));
  const client = createClient({ url: `file:${join(dir, "test.sqlite")}` });
  const batch = [
    { sql: 'INSERT INTO "catalog_anime" ("id", "value", "show_in_recent") VALUES (?, ?, 1)', args: [1, "one"] },
    { sql: 'INSERT INTO "catalog_anime" ("id", "value") VALUES (?, ?)', args: [2, "two"] },
  ];
  try {
    await client.execute("CREATE TABLE catalog_anime (id INTEGER PRIMARY KEY, value TEXT NOT NULL, show_in_recent INTEGER NOT NULL DEFAULT 0)");
    assert.equal(await reconcileTursoBatch(client, batch), "not_committed");

    await executeTursoBatchAtomically(client, batch);
    assert.equal(await reconcileTursoBatch(client, batch), "committed");

    await client.execute("DELETE FROM catalog_anime WHERE id = 2");
    assert.equal(await reconcileTursoBatch(client, batch), "unknown");

    await client.execute("UPDATE catalog_anime SET value = 'different' WHERE id = 1");
    assert.equal(await reconcileTursoBatch(client, [batch[0]!]), "unknown");

    assert.equal(await reconcileTursoBatch(client, [
      { sql: "INSERT INTO unsupported_table (id) VALUES (?)", args: [1] },
    ]), "unknown");
  } finally {
    await client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

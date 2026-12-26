import assert from "node:assert/strict";
import test from "node:test";
import { createClient } from "@libsql/client/node";
import {
  getTursoEntitiesClient,
  readTursoEntitiesConfig,
  resetTursoEntitiesClientForTests,
} from "@/lib/turso-entities";
import {
  ensureTursoEntitiesSchema,
  inspectTursoEntitiesSchema,
} from "@/lib/turso-entities-schema.server";

test("hikari-entities exige as próprias credenciais e não usa fallback", () => {
  assert.equal(readTursoEntitiesConfig({}).reason, "missing_both");
  assert.equal(readTursoEntitiesConfig({
    TURSO_CATALOG_PRIMARY_DATABASE_URL: "libsql://catalog.turso.io",
    TURSO_CATALOG_PRIMARY_AUTH_TOKEN: "catalog-token",
  }).configured, false);
  assert.equal(getTursoEntitiesClient({ envOverride: {} }), null);
  resetTursoEntitiesClientForTests();
});

test("schema hikari-entities aplica migration própria sem FK entre bancos", async () => {
  const db = createClient({ url: ":memory:" });
  try {
    const first = await ensureTursoEntitiesSchema({ clientOverride: db });
    assert.deepEqual(first.appliedVersions, [1]);
    const second = await ensureTursoEntitiesSchema({ clientOverride: db });
    assert.deepEqual(second.appliedVersions, []);
    assert.equal(second.currentVersion, 1);

    const inspection = await inspectTursoEntitiesSchema({ clientOverride: db });
    assert.equal(inspection.schemaReady, true);
    assert.deepEqual(inspection.missingTables, []);

    for (const table of ["anime_character", "anime_studio", "anime_company", "anime_staff"]) {
      const foreignKeys = await db.execute(`PRAGMA foreign_key_list("${table}")`);
      assert.equal(
        foreignKeys.rows.some((row) => String(row.table) === "catalog_anime"),
        false,
        `${table} não pode depender de catalog_anime em outro banco`,
      );
    }
  } finally {
    await db.close();
  }
});

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import type { Sql } from "@/lib/db";
import { executeAdminUpsertCatalogAnime } from "@/lib/catalog-admin-ops.server";
import {
  buildAnimeRecentBadgesKey,
  buildAnimeRecentBadgesLookupFromRows,
  findAnimeRecentBadgesInLookup,
  mergeStoredAnimeRecentBadgesRows,
} from "@/lib/catalog-badges";

const openPgInstances: PGlite[] = [];

afterEach(async () => {
  while (openPgInstances.length > 0) {
    const pg = openPgInstances.pop();
    if (pg) await pg.close();
  }
});

async function createMemoryAdminPg(): Promise<{
  pg: PGlite;
  sql: Sql;
  withTx: <T>(cb: (tx: Sql) => Promise<T>) => Promise<T>;
}> {
  const pg = new PGlite({ extensions: { pg_trgm } });
  await pg.waitReady;
  openPgInstances.push(pg);

  const migrationsDir = path.resolve(process.cwd(), "migrations/admin");
  const sqlFiles = fs
    .readdirSync(migrationsDir)
    .filter((f) => /^\d+.*\.sql$/i.test(f))
    .sort();

  for (const file of sqlFiles) {
    const content = fs.readFileSync(path.join(migrationsDir, file), "utf8");
    await pg.exec(content);
  }

  const wrapExec = (exec: {
    query: <T = Record<string, unknown>>(
      text: string,
      params?: unknown[],
    ) => Promise<{ rows: T[] }>;
  }): Sql => {
    const fn = (async <T = Record<string, unknown>>(
      strings: TemplateStringsArray,
      ...values: unknown[]
    ): Promise<T[]> => {
      const text = strings.reduce(
        (acc, part, idx) => acc + part + (idx < values.length ? `$${idx + 1}` : ""),
        "",
      );
      const res = await exec.query<T>(text, values);
      return res.rows;
    }) as unknown as Sql;

    fn.query = async <T = Record<string, unknown>>(
      text: string,
      params?: unknown[],
    ): Promise<T[]> => {
      const res = await exec.query<T>(text, params);
      return res.rows;
    };

    fn.transaction = <T>(cb: (tx: Sql) => Promise<T>) =>
      pg.transaction((tx) => cb(wrapExec(tx)));

    return fn;
  };

  return {
    pg,
    sql: wrapExec(pg),
    withTx: <T>(cb: (tx: Sql) => Promise<T>) =>
      pg.transaction((tx) => cb(wrapExec(tx))),
  };
}

async function readAllRows(
  sql: Sql,
  table: "catalog_anime_recent_badges" | "admin_settings",
): Promise<Array<{ key: string; value: string }>> {
  return sql.query<{ key: string; value: string }>(
    `SELECT "key", "value" FROM "${table}" ORDER BY "key" ASC;`,
  );
}

test("HIKARI ADMIN badges override legacy admin_settings without backfilling them", () => {
  const animeId = "anime-legacy";
  const key = buildAnimeRecentBadgesKey(animeId);
  const rows = mergeStoredAnimeRecentBadgesRows(
    [
      {
        key,
        value: JSON.stringify({
          animeId,
          lancamento: false,
          novo: true,
          final: false,
        }),
      },
    ],
    [
      {
        key,
        value: JSON.stringify({
          animeId,
          lancamento: true,
          novo: false,
          final: false,
        }),
      },
      {
        key: buildAnimeRecentBadgesKey("anime-legacy-only"),
        value: JSON.stringify({
          animeId: "anime-legacy-only",
          lancamento: true,
          novo: false,
          final: false,
        }),
      },
    ],
  );
  const lookup = buildAnimeRecentBadgesLookupFromRows(rows);

  assert.deepEqual(
    findAnimeRecentBadgesInLookup(lookup, { id: animeId }),
    { lancamento: false, novo: true, final: false },
  );
  assert.deepEqual(
    findAnimeRecentBadgesInLookup(lookup, { id: "anime-legacy-only" }),
    { lancamento: true, novo: false, final: false },
  );
  assert.equal(rows.length, 2);
});

test("HIKARI ADMIN badge tombstones shadow legacy values without deleting them", () => {
  const animeId = "anime-deleted";
  const key = buildAnimeRecentBadgesKey(animeId);
  const rows = mergeStoredAnimeRecentBadgesRows(
    [
      {
        key,
        value: JSON.stringify({
          animeId,
          lancamento: false,
          novo: false,
          final: false,
          deleted: true,
        }),
      },
    ],
    [
      {
        key,
        value: JSON.stringify({
          animeId,
          lancamento: false,
          novo: true,
          final: false,
        }),
      },
    ],
  );

  assert.equal(
    findAnimeRecentBadgesInLookup(
      buildAnimeRecentBadgesLookupFromRows(rows),
      { id: animeId },
    ),
    null,
  );
  assert.equal(rows.length, 1);
});

test("executeAdminUpsertCatalogAnime persists badges on create, preserves on implicit edit, updates on explicit edit, and respects admin_settings", async () => {
  const { sql, withTx } = await createMemoryAdminPg();
  const animeId = "anime-badge-test";
  const badgeKey = buildAnimeRecentBadgesKey(animeId);
  const legacyValue = JSON.stringify({
    animeId,
    lancamento: true,
    novo: true,
    final: false,
  });

  await sql.query(
    `INSERT INTO "admin_settings" ("key", "value") VALUES ($1, $2);`,
    [badgeKey, legacyValue],
  );

  // 1. Criar anime com edição explícita dos selos -> grava em catalog_anime_recent_badges
  await executeAdminUpsertCatalogAnime(
    {
      id: animeId,
      title: "Anime Badge Test",
      anilistId: 500001,
      recentBadges: { lancamento: true, novo: false, final: false },
      badgesExplicitlyEdited: true,
    },
    { redisOverride: null, withTransactionOverride: withTx },
  );

  let adminRows = await readAllRows(sql, "catalog_anime_recent_badges");
  assert.equal(adminRows.length, 1);
  assert.equal(adminRows[0].key, badgeKey);
  assert.deepEqual(
    {
      lancamento: JSON.parse(adminRows[0].value).lancamento,
      novo: JSON.parse(adminRows[0].value).novo,
      final: JSON.parse(adminRows[0].value).final,
      deleted: JSON.parse(adminRows[0].value).deleted,
    },
    { lancamento: true, novo: false, final: false, deleted: undefined },
  );

  // 2. Editar anime SEM badgesExplicitlyEdited -> preserva selos existentes
  await executeAdminUpsertCatalogAnime(
    {
      id: animeId,
      title: "Anime Badge Test Updated",
      recentBadges: { lancamento: false, novo: true, final: true },
      badgesExplicitlyEdited: false,
    },
    { redisOverride: null, withTransactionOverride: withTx },
  );

  adminRows = await readAllRows(sql, "catalog_anime_recent_badges");
  assert.equal(adminRows.length, 1);
  assert.deepEqual(
    {
      lancamento: JSON.parse(adminRows[0].value).lancamento,
      novo: JSON.parse(adminRows[0].value).novo,
      final: JSON.parse(adminRows[0].value).final,
    },
    { lancamento: true, novo: false, final: false },
  );

  // 3. Editar anime COM badgesExplicitlyEdited e novo conjunto de selos -> atualiza
  await executeAdminUpsertCatalogAnime(
    {
      id: animeId,
      title: "Anime Badge Test Updated",
      recentBadges: { lancamento: false, novo: true, final: false },
      badgesExplicitlyEdited: true,
    },
    { redisOverride: null, withTransactionOverride: withTx },
  );

  adminRows = await readAllRows(sql, "catalog_anime_recent_badges");
  assert.equal(adminRows.length, 1);
  assert.deepEqual(
    {
      lancamento: JSON.parse(adminRows[0].value).lancamento,
      novo: JSON.parse(adminRows[0].value).novo,
      final: JSON.parse(adminRows[0].value).final,
    },
    { lancamento: false, novo: true, final: false },
  );

  // 4. Editar com todos os selos false explicitamente -> sobrescreve legado em leitura sem alterar admin_settings
  await executeAdminUpsertCatalogAnime(
    {
      id: animeId,
      title: "Anime Badge Test Updated",
      recentBadges: { lancamento: false, novo: false, final: false },
      badgesExplicitlyEdited: true,
    },
    { redisOverride: null, withTransactionOverride: withTx },
  );

  adminRows = await readAllRows(sql, "catalog_anime_recent_badges");
  let legacyRows = await readAllRows(sql, "admin_settings");
  const allFalseMerged = findAnimeRecentBadgesInLookup(
    buildAnimeRecentBadgesLookupFromRows(
      mergeStoredAnimeRecentBadgesRows(adminRows, legacyRows),
    ),
    { id: animeId },
  );
  assert.deepEqual(allFalseMerged, {
    lancamento: false,
    novo: false,
    final: false,
  });
  assert.deepEqual(legacyRows, [{ key: badgeKey, value: legacyValue }]);

  // 5. Limpeza explícita (recentBadges: null) -> grava tombstone que oculta legado sem apagá-lo
  await executeAdminUpsertCatalogAnime(
    {
      id: animeId,
      title: "Anime Badge Test Updated",
      recentBadges: null,
      badgesExplicitlyEdited: true,
    },
    { redisOverride: null, withTransactionOverride: withTx },
  );

  adminRows = await readAllRows(sql, "catalog_anime_recent_badges");
  legacyRows = await readAllRows(sql, "admin_settings");
  assert.equal(adminRows.length, 1);
  assert.equal(JSON.parse(adminRows[0].value).deleted, true);
  assert.equal(
    findAnimeRecentBadgesInLookup(
      buildAnimeRecentBadgesLookupFromRows(
        mergeStoredAnimeRecentBadgesRows(adminRows, legacyRows),
      ),
      { id: animeId },
    ),
    null,
  );
  assert.deepEqual(legacyRows, [{ key: badgeKey, value: legacyValue }]);
});

test("executeAdminUpsertCatalogAnime updates canonical badge key and tombstones old alias keys", async () => {
  const { sql, withTx } = await createMemoryAdminPg();
  const canonicalId = "anime-canonical-1";
  const oldAlias1 = "anime-old-alias-1";
  const oldAlias2 = "anime-old-alias-2";

  await executeAdminUpsertCatalogAnime(
    {
      id: canonicalId,
      title: "Canonical Alias Anime",
      anilistId: 777001,
      recentBadges: { lancamento: true, novo: false, final: false },
      badgesExplicitlyEdited: true,
    },
    { redisOverride: null, withTransactionOverride: withTx },
  );

  await sql.query(
    `INSERT INTO "catalog_anime_id_alias" ("old_id", "current_id", "anilist_id")
     VALUES ($1, $3, 777001), ($2, $3, 777001);`,
    [oldAlias1, oldAlias2, canonicalId],
  );
  await sql.query(
    `INSERT INTO "catalog_anime_recent_badges" ("key", "value")
     VALUES ($1, $3), ($2, $4);`,
    [
      buildAnimeRecentBadgesKey(oldAlias1),
      buildAnimeRecentBadgesKey(oldAlias2),
      JSON.stringify({ animeId: oldAlias1, lancamento: true, novo: false, final: false }),
      JSON.stringify({ animeId: oldAlias2, lancamento: false, novo: true, final: false }),
    ],
  );

  await executeAdminUpsertCatalogAnime(
    {
      id: canonicalId,
      title: "Canonical Alias Anime",
      anilistId: 777001,
      recentBadges: { lancamento: false, novo: false, final: true },
      badgesExplicitlyEdited: true,
    },
    { redisOverride: null, withTransactionOverride: withTx },
  );

  const adminRows = await readAllRows(sql, "catalog_anime_recent_badges");
  const byKey = new Map(adminRows.map((row) => [row.key, JSON.parse(row.value)]));

  const canonicalRow = byKey.get(buildAnimeRecentBadgesKey(canonicalId));
  assert.equal(canonicalRow.lancamento, false);
  assert.equal(canonicalRow.novo, false);
  assert.equal(canonicalRow.final, true);
  assert.equal(canonicalRow.deleted, undefined);

  assert.equal(byKey.get(buildAnimeRecentBadgesKey(oldAlias1)).deleted, true);
  assert.equal(byKey.get(buildAnimeRecentBadgesKey(oldAlias2)).deleted, true);
});


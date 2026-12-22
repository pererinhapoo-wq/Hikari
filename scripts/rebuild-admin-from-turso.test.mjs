import { test } from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { createClient } from "@libsql/client/node";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import {
  REBUILD_ENTITY_ORDER,
  convertAnimeAliasRow,
  convertCatalogAnimeIdAliasRow,
  convertCatalogAnimeRow,
  convertCatalogEpisodeRow,
  convertCatalogSeasonRow,
  convertEpisodeSourceRow,
  createReadOnlyEpisodeClient,
  createReadOnlyTursoClient,
  detectAliasCycles,
  parseRebuildAdminArgs,
  runRebuildAdminFromTurso,
  validateRebuildEnv,
} from "./rebuild-admin-from-turso.mjs";

const noopLogger = { log() {}, warn() {}, error() {} };

const TURSO_BASE_DDL = `
  CREATE TABLE "catalog_anime" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "title" TEXT NOT NULL,
    "anilistId" INTEGER UNIQUE,
    "malId" INTEGER UNIQUE,
    "kitsuId" INTEGER UNIQUE,
    "titleRomaji" TEXT,
    "titleEnglish" TEXT,
    "titleNative" TEXT,
    "cover" TEXT,
    "banner" TEXT,
    "synopsis" TEXT,
    "format" TEXT,
    "status" TEXT,
    "episodesCount" INTEGER,
    "year" INTEGER,
    "season" TEXT,
    "genres" TEXT NOT NULL DEFAULT '[]',
    "trailerId" TEXT,
    "title_norm" TEXT,
    "search_blob" TEXT,
    "hidden" INTEGER NOT NULL DEFAULT 0,
    "score" INTEGER,
    "popularity" INTEGER,
    "trending" INTEGER,
    "archived_at" TEXT,
    "episode_history" TEXT NOT NULL DEFAULT '[]',
    "country_of_origin" TEXT,
    "duplicate_of_id" TEXT,
    __SHOW_IN_RECENT__
    "createdAt" TEXT NOT NULL,
    "updatedAt" TEXT NOT NULL
  );
  CREATE TABLE "catalog_season" (
    "animeId" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "title" TEXT,
    "position" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TEXT NOT NULL,
    PRIMARY KEY ("animeId", "number")
  );
  CREATE TABLE "catalog_episode" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "animeId" TEXT NOT NULL,
    "seasonNumber" INTEGER NOT NULL DEFAULT 1,
    "number" INTEGER NOT NULL,
    "title" TEXT,
    "thumbnail" TEXT,
    "duration" TEXT,
    "synopsis" TEXT,
    "videoUrl" TEXT,
    "videoUrl2" TEXT,
    "videoUrl3" TEXT,
    "videoUrl4" TEXT,
    "videoUrl5" TEXT,
    "hikari_player_episode_id" TEXT,
    "audio" TEXT,
    "opening_start_seconds" INTEGER,
    "opening_end_seconds" INTEGER,
    "badge_lancamento" INTEGER NOT NULL DEFAULT 0,
    "badge_novo" INTEGER NOT NULL DEFAULT 0,
    "badge_final" INTEGER NOT NULL DEFAULT 0,
    "published" INTEGER NOT NULL DEFAULT 1,
    "publishedAt" TEXT,
    "createdAt" TEXT NOT NULL,
    "updatedAt" TEXT NOT NULL
  );
  CREATE TABLE "episode_sources" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "episode_id" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "external_id" TEXT NOT NULL DEFAULT '',
    "lang" TEXT NOT NULL DEFAULT 'sub',
    "quality" TEXT,
    "priority" INTEGER NOT NULL DEFAULT 0,
    "status" TEXT NOT NULL DEFAULT 'active',
    "fail_count" INTEGER NOT NULL DEFAULT 0,
    "last_checked_at" TEXT,
    "name_path" TEXT,
    "url_path" TEXT,
    "img_url" TEXT,
    "page_url" TEXT,
    "direct_url" TEXT,
    "resolved_at" TEXT,
    "created_at" TEXT NOT NULL
  );
  CREATE TABLE "catalog_anime_id_alias" (
    "old_id" TEXT NOT NULL PRIMARY KEY,
    "current_id" TEXT,
    "anilist_id" INTEGER,
    "mal_id" INTEGER,
    "kitsu_id" INTEGER,
    "title_norm" TEXT,
    "format" TEXT,
    "year" INTEGER,
    "is_dubbed" INTEGER NOT NULL DEFAULT 0,
    "episode_history" TEXT NOT NULL DEFAULT '[]',
    "archived_at" TEXT,
    "created_at" TEXT NOT NULL,
    "updated_at" TEXT NOT NULL
  );
  CREATE TABLE "anime_alias" (
    "anime_id" TEXT NOT NULL,
    "alias" TEXT NOT NULL,
    "alias_norm" TEXT NOT NULL,
    PRIMARY KEY ("anime_id", "alias_norm")
  );
  CREATE TABLE "_turso_migrations" ("version" INTEGER PRIMARY KEY, "name" TEXT NOT NULL);
  CREATE TABLE "turso_sync_state" ("entity" TEXT PRIMARY KEY, "status" TEXT NOT NULL);
  CREATE TABLE "catalog_anime_fts" ("anime_id" TEXT, "combined_text" TEXT);
`;

async function createMemoryTurso({ includeShowInRecent = true } = {}) {
  const client = createClient({ url: ":memory:" });
  const ddl = TURSO_BASE_DDL.replace(
    "__SHOW_IN_RECENT__",
    includeShowInRecent ? `"show_in_recent" INTEGER NOT NULL DEFAULT 1,` : "",
  );
  await client.executeMultiple(ddl);
  return client;
}

async function createMemoryAdminPg() {
  const pg = new PGlite({ extensions: { pg_trgm } });
  await pg.waitReady;
  const migrationsDir = join(process.cwd(), "migrations", "admin");
  const files = (await readdir(migrationsDir))
    .filter((f) => f.endsWith(".sql"))
    .sort();
  for (const file of files) {
    const sql = await readFile(join(migrationsDir, file), "utf8");
    await pg.exec(sql);
  }
  const executedQueries = [];
  const adapter = {
    async query(text, params = []) {
      const normalized = text.trim();
      executedQueries.push(normalized);
      if (/^SELECT pg_try_advisory_lock/i.test(normalized)) {
        return { rows: [{ acquired: true }] };
      }
      if (/^SELECT pg_advisory_unlock/i.test(normalized)) {
        return { rows: [{ pg_advisory_unlock: true }] };
      }
      if (/^BEGIN$/i.test(normalized)) {
        await pg.exec("BEGIN");
        return { rows: [], rowCount: 0 };
      }
      if (/^COMMIT$/i.test(normalized)) {
        await pg.exec("COMMIT");
        return { rows: [], rowCount: 0 };
      }
      if (/^ROLLBACK$/i.test(normalized)) {
        await pg.exec("ROLLBACK");
        return { rows: [], rowCount: 0 };
      }
      const res = await pg.query(text, params);
      return {
        rows: res.rows ?? [],
        rowCount: res.affectedRows ?? res.rows?.length ?? 0,
      };
    },
    release() {},
  };
  return { pg, adapter, executedQueries };
}

async function createMemoryEpisodePg() {
  const pg = new PGlite();
  await pg.waitReady;
  await pg.exec(`
    CREATE TABLE "catalog_anime" (
      "id" text PRIMARY KEY,
      "show_in_recent" boolean NOT NULL DEFAULT false
    );
    CREATE TABLE "catalog_episode" (
      "id" text PRIMARY KEY,
      "animeId" text NOT NULL,
      "seasonNumber" integer NOT NULL,
      "number" integer NOT NULL,
      "audio" text,
      "hikari_player_episode_id" text,
      "thumbnail" text
    );
  `);
  const executedQueries = [];
  const adapter = {
    async query(text, params = []) {
      executedQueries.push(text.trim());
      const res = await pg.query(text, params);
      return { rows: res.rows ?? [] };
    },
    release() {},
  };
  return { pg, adapter, executedQueries };
}

async function seedValidTursoCatalog(turso, { includeShowInRecent = true } = {}) {
  const showCol = includeShowInRecent ? `, "show_in_recent"` : "";
  const showVal = includeShowInRecent ? `, 1` : "";
  await turso.execute({
    sql: `INSERT INTO "catalog_anime" (
            "id", "title", "anilistId", "malId", "kitsuId",
            "titleRomaji", "titleEnglish", "titleNative",
            "cover", "banner", "synopsis", "format", "status",
            "episodesCount", "year", "season", "genres", "trailerId",
            "title_norm", "search_blob", "hidden", "score", "popularity", "trending",
            "archived_at", "episode_history", "country_of_origin", "duplicate_of_id"${showCol},
            "createdAt", "updatedAt"
          ) VALUES (
            'anime-1', 'Frieren', 154587, 52991, 46474,
            'Sousou no Frieren', 'Frieren: Beyond Journey''s End', '葬送のフリーレン',
            'https://cdn.example/cover.jpg', 'https://cdn.example/banner.jpg', 'Sinopse', 'TV', 'FINISHED',
            28, 2023, 'FALL', '["Adventure","Drama","Fantasy"]', 'yt-123',
            'frieren', 'frieren sousou', 0, 91, 1000, 50,
            NULL, '[{"seasonNumber":1,"number":1}]', 'JP', NULL${showVal},
            '2025-01-01T10:00:00.000Z', '2025-01-02T10:00:00.000Z'
          )`,
    args: [],
  });
  await turso.execute({
    sql: `INSERT INTO "catalog_season" ("animeId", "number", "title", "position", "createdAt")
          VALUES ('anime-1', 1, 'Temporada 1', 0, '2025-01-01T10:05:00.000Z')`,
    args: [],
  });
  await turso.execute({
    sql: `INSERT INTO "catalog_episode" (
            "id", "animeId", "seasonNumber", "number", "title", "thumbnail", "duration", "synopsis",
            "videoUrl", "videoUrl2", "videoUrl3", "videoUrl4", "videoUrl5",
            "hikari_player_episode_id", "audio", "opening_start_seconds", "opening_end_seconds",
            "badge_lancamento", "badge_novo", "badge_final", "published", "publishedAt",
            "createdAt", "updatedAt"
          ) VALUES (
            'ep-1', 'anime-1', 1, 1, 'Episódio 1', 'https://cdn.example/ep1.jpg', '24:00', 'Ep sinopse',
            'https://video.example/1.m3u8', NULL, NULL, NULL, NULL,
            'HP_EP_001', 'sub', 60, 150,
            1, 0, 1, 1, '2025-01-02T12:00:00.000Z',
            '2025-01-01T12:00:00.000Z', '2025-01-02T12:00:00.000Z'
          )`,
    args: [],
  });
  await turso.execute({
    sql: `INSERT INTO "episode_sources" (
            "id", "episode_id", "provider", "external_id", "lang", "quality", "priority",
            "status", "fail_count", "last_checked_at", "name_path", "url_path", "img_url",
            "page_url", "direct_url", "resolved_at", "created_at"
          ) VALUES (
            '11111111-2222-3333-4444-555555555555', 'ep-1', 'provider-a', 'ext-1', 'sub', '1080p', 0,
            'active', 0, '2025-01-02T13:00:00.000Z', 'nome', '/ep-1', 'https://cdn.example/s1.jpg',
            'https://page.example/1', 'https://direct.example/1.m3u8', '2025-01-02T13:00:00.000Z',
            '2025-01-01T13:00:00.000Z'
          )`,
    args: [],
  });
  await turso.execute({
    sql: `INSERT INTO "catalog_anime_id_alias" (
            "old_id", "current_id", "anilist_id", "mal_id", "kitsu_id", "title_norm",
            "format", "year", "is_dubbed", "episode_history", "archived_at", "created_at", "updated_at"
          ) VALUES (
            'anime-1-old', 'anime-1', 154587, 52991, 46474, 'frieren',
            'TV', 2023, 1, '[]', NULL, '2025-01-01T10:00:00.000Z', '2025-01-02T10:00:00.000Z'
          )`,
    args: [],
  });
  await turso.execute({
    sql: `INSERT INTO "anime_alias" ("anime_id", "alias", "alias_norm")
          VALUES ('anime-1', 'Frieren: Beyond', 'frieren beyond')`,
    args: [],
  });
}

test("conversão de todos os tipos e defaults conservadores", () => {
  const anime = convertCatalogAnimeRow({
    id: "a1",
    title: "Anime 1",
    genres: '["Action","Sci-Fi"]',
    hidden: 1,
    show_in_recent: 0,
    episode_history: '[{"seasonNumber":1,"number":2}]',
    archived_at: "2025-02-01T00:00:00Z",
    createdAt: "2025-01-01T00:00:00Z",
    updatedAt: "2025-01-02T00:00:00Z",
  });
  assert.deepEqual(anime.genres, ["Action", "Sci-Fi"]);
  assert.equal(anime.hidden, true);
  assert.equal(anime.show_in_recent, false);
  assert.deepEqual(anime.manual_fields, []);
  assert.equal(anime.episode_history, '[{"seasonNumber":1,"number":2}]');
  assert.equal(anime.archived_at, "2025-02-01T00:00:00.000Z");

  const ep = convertCatalogEpisodeRow({
    id: "ep1",
    animeId: "a1",
    seasonNumber: 1,
    number: 1,
    audio: "dub",
    badge_lancamento: 1,
    badge_novo: 0,
    badge_final: 1,
    published: 0,
    createdAt: "2025-01-01T00:00:00Z",
    updatedAt: "2025-01-02T00:00:00Z",
  });
  assert.equal(ep.authorId, null);
  assert.equal(ep.audio, "dub");
  assert.equal(ep.badge_lancamento, true);
  assert.equal(ep.badge_novo, false);
  assert.equal(ep.badge_final, true);
  assert.equal(ep.published, false);

  const src = convertEpisodeSourceRow({
    id: "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE",
    episode_id: "ep1",
    provider: "prov",
    created_at: "2025-01-01T00:00:00Z",
  });
  assert.equal(src.id, "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");

  const alias = convertCatalogAnimeIdAliasRow({
    old_id: "old-a",
    current_id: "a1",
    is_dubbed: 1,
    episode_history: "[]",
    created_at: "2025-01-01T00:00:00Z",
    updated_at: "2025-01-02T00:00:00Z",
  });
  assert.equal(alias.is_dubbed, true);

  assert.equal(convertCatalogSeasonRow({ animeId: "a1", number: 1, position: 0, createdAt: "2025-01-01T00:00:00Z" }).animeId, "a1");
  assert.equal(convertAnimeAliasRow({ anime_id: "a1", alias: "Alias", alias_norm: "alias" }).alias_norm, "alias");
});

test("parseRebuildAdminArgs e validateRebuildEnv impõem confirmação explícita e isolamento sem fallback", () => {
  assert.equal(parseRebuildAdminArgs([]).mode, "dry-run");
  assert.equal(parseRebuildAdminArgs(["--dry-run"]).mode, "dry-run");
  assert.throws(
    () => parseRebuildAdminArgs(["--apply"]),
    /BLOQUEIO.*--confirm-target=HIKARI_ADMIN_DATABASE_URL/,
  );
  assert.throws(
    () => parseRebuildAdminArgs(["--apply", "--confirm-target=DATABASE_URL"]),
    /BLOQUEIO.*--confirm-target=HIKARI_ADMIN_DATABASE_URL/,
  );
  assert.equal(
    parseRebuildAdminArgs(["--apply", "--confirm-target=HIKARI_ADMIN_DATABASE_URL"]).mode,
    "apply",
  );

  // Sem fallback para DATABASE_URL quando HIKARI_ADMIN_DATABASE_URL está ausente
  assert.throws(
    () =>
      validateRebuildEnv({
        TURSO_CATALOG_DATABASE_URL: "libsql://hikari-catalog.turso.io",
        TURSO_CATALOG_AUTH_TOKEN: "tok",
        DATABASE_URL: "postgresql://u:p@ep-legacy.us-east-2.aws.neon.tech/neondb",
      }),
    /HIKARI_ADMIN_DATABASE_URL não está definida/,
  );

  // Bloqueia colisão com HIKARI_EPISODE_DATABASE_URL
  assert.throws(
    () =>
      validateRebuildEnv({
        TURSO_CATALOG_DATABASE_URL: "libsql://hikari-catalog.turso.io",
        TURSO_CATALOG_AUTH_TOKEN: "tok",
        HIKARI_ADMIN_DATABASE_URL:
          "postgresql://u:p@ep-shared.us-east-2.aws.neon.tech/db",
        HIKARI_EPISODE_DATABASE_URL:
          "postgresql://u2:p2@ep-shared-pooler.us-east-2.aws.neon.tech/db",
      }),
    /BLOQUEIO DE ISOLAMENTO.*HIKARI_EPISODE_DATABASE_URL/,
  );
});

test("proteção estrita somente leitura para Turso e HIKARI EPISODE STORAGE", async () => {
  const roTurso = createReadOnlyTursoClient({
    async execute() {
      return { rows: [] };
    },
  });
  await assert.rejects(
    () => roTurso.execute(`INSERT INTO "catalog_anime" VALUES ('x')`),
    /BLOQUEIO/,
  );
  await assert.rejects(
    () => roTurso.execute(`DELETE FROM "catalog_anime"`),
    /BLOQUEIO/,
  );
  await assert.rejects(() => roTurso.batch([]), /BLOQUEIO/);
  await assert.rejects(() => roTurso.transaction(), /BLOQUEIO/);
  await assert.rejects(() => roTurso.executeMultiple("SELECT 1; SELECT 2;"), /BLOQUEIO/);

  const roEp = createReadOnlyEpisodeClient({
    async query() {
      return { rows: [] };
    },
  });
  await assert.rejects(
    () => roEp.query(`UPDATE "catalog_episode" SET "audio" = 'dub'`),
    /Blocked non-read-only/,
  );
});

test("dry-run sem escrita, apply preserva IDs/ordem pai->filho, ignora tabelas internas e é idempotente", async () => {
  const turso = await createMemoryTurso();
  const { pg, adapter, executedQueries } = await createMemoryAdminPg();
  const { pg: epPg, adapter: epAdapter, executedQueries: epQueries } = await createMemoryEpisodePg();
  try {
    await seedValidTursoCatalog(turso);
    await epPg.exec(`
      INSERT INTO "catalog_anime" ("id", "show_in_recent") VALUES ('anime-1', false);
      INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "audio", "hikari_player_episode_id", "thumbnail")
      VALUES ('ep-1', 'anime-1', 1, 1, 'sub', 'HP_EP_OVERRIDE', 'https://cdn.example/ep1.jpg');
    `);

    const dry = await runRebuildAdminFromTurso({
      argv: [],
      tursoClientOverride: turso,
      adminClientOverride: adapter,
      episodeClientOverride: epAdapter,
      logger: noopLogger,
    });
    assert.equal(dry.mode, "dry-run");
    assert.equal(dry.safeToRebuild, true);
    assert.equal(dry.applied, false);
    for (const tbl of REBUILD_ENTITY_ORDER) {
      assert.equal(dry.stats[tbl].plannedInserts, 1, `plannedInserts para ${tbl}`);
    }
    assert.deepEqual(
      dry.ignoredTursoInternalTables.sort(),
      ["_turso_migrations", "catalog_anime_fts", "turso_sync_state"],
    );
    assert.equal(dry.episodeStorageComparison.checked, true);
    assert.equal(dry.episodeStorageComparison.summary.showInRecentDivergenceCount, 1);
    assert.equal(dry.episodeStorageComparison.summary.episodeDivergenceCount, 1);
    assert.equal(
      executedQueries.some((q) => /^INSERT\b/i.test(q)),
      false,
      "dry-run não deve executar INSERT",
    );
    assert.equal(
      epQueries.every((q) => /^SELECT\b/i.test(q)),
      true,
      "HIKARI EPISODE STORAGE deve receber somente SELECT",
    );

    const applied = await runRebuildAdminFromTurso({
      argv: ["--apply", "--confirm-target=HIKARI_ADMIN_DATABASE_URL", "--batch-size=2"],
      tursoClientOverride: turso,
      adminClientOverride: adapter,
      episodeClientOverride: epAdapter,
      logger: noopLogger,
    });
    assert.equal(applied.applied, true);
    const insertQueries = executedQueries.filter((q) => /^INSERT INTO public\./i.test(q));
    const insertOrder = insertQueries.map((q) => q.match(/INSERT INTO public\."([^"]+)"/)[1]);
    assert.deepEqual(insertOrder, REBUILD_ENTITY_ORDER);

    const savedAnime = (await pg.query(`SELECT "id", "genres", "hidden", "manual_fields" FROM "catalog_anime"`)).rows[0];
    assert.equal(savedAnime.id, "anime-1");
    assert.deepEqual(savedAnime.genres, ["Adventure", "Drama", "Fantasy"]);
    assert.equal(savedAnime.hidden, false);
    assert.deepEqual(savedAnime.manual_fields, []);

    const savedEp = (await pg.query(`SELECT "id", "authorId", "hikari_player_episode_id" FROM "catalog_episode"`)).rows[0];
    assert.equal(savedEp.id, "ep-1");
    assert.equal(savedEp.authorId, null);
    assert.equal(savedEp.hikari_player_episode_id, "HP_EP_001");

    // Reexecução idempotente: zero inserções novas e zero conflitos
    const rerun = await runRebuildAdminFromTurso({
      argv: ["--apply", "--confirm-target=HIKARI_ADMIN_DATABASE_URL"],
      tursoClientOverride: turso,
      adminClientOverride: adapter,
      episodeClientOverride: epAdapter,
      logger: noopLogger,
    });
    assert.equal(rerun.safeToRebuild, true);
    for (const tbl of REBUILD_ENTITY_ORDER) {
      assert.equal(rerun.stats[tbl].alreadyExisting, 1);
      assert.equal(rerun.stats[tbl].plannedInserts, 0);
      assert.equal(rerun.stats[tbl].inserted, 0);
    }
    assert.equal(
      epQueries.every((q) => /^SELECT\b/i.test(q)),
      true,
    );
  } finally {
    turso.close();
    await pg.close();
    await epPg.close();
  }
});

test("bloqueia UUID inválido, FK quebrada, conflitos de ID/chave única e ciclos de alias (fail-closed)", async () => {
  const turso = await createMemoryTurso();
  const { pg, adapter } = await createMemoryAdminPg();
  try {
    await seedValidTursoCatalog(turso);
    // Conflito de ID existente em catalog_anime com título divergente
    await pg.exec(`
      INSERT INTO "catalog_anime" ("id", "title", "anilistId") VALUES ('anime-1', 'Outro Titulo', 999999);
    `);
    // Conflito de chave única (anilistId) em outro anime
    await turso.execute({
      sql: `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "genres", "hidden", "show_in_recent", "episode_history", "createdAt", "updatedAt")
            VALUES ('anime-2', 'Dup Anilist', 999999, '[]', 0, 0, '[]', '2025-01-01T00:00:00Z', '2025-01-01T00:00:00Z')`,
      args: [],
    });
    // FK quebrada em catalog_season
    await turso.execute({
      sql: `INSERT INTO "catalog_season" ("animeId", "number", "title", "position", "createdAt")
            VALUES ('missing-anime', 1, 'Orfã', 0, '2025-01-01T00:00:00Z')`,
      args: [],
    });
    // UUID inválido em episode_sources
    await turso.execute({
      sql: `INSERT INTO "episode_sources" ("id", "episode_id", "provider", "created_at")
            VALUES ('not-a-uuid', 'ep-1', 'prov', '2025-01-01T00:00:00Z')`,
      args: [],
    });
    // Ciclo multi-hop em catalog_anime_id_alias
    await turso.execute({
      sql: `INSERT INTO "catalog_anime_id_alias" ("old_id", "current_id", "is_dubbed", "episode_history", "created_at", "updated_at")
            VALUES ('cyc-a', 'cyc-b', 0, '[]', '2025-01-01T00:00:00Z', '2025-01-01T00:00:00Z'),
                   ('cyc-b', 'cyc-a', 0, '[]', '2025-01-01T00:00:00Z', '2025-01-01T00:00:00Z')`,
      args: [],
    });

    const dry = await runRebuildAdminFromTurso({
      argv: ["--dry-run"],
      tursoClientOverride: turso,
      adminClientOverride: adapter,
      logger: noopLogger,
    });
    assert.equal(dry.safeToRebuild, false);
    assert.equal(dry.issues.idConflicts.length, 1);
    assert.equal(dry.issues.uniqueConflicts.length, 1);
    assert.equal(dry.issues.brokenForeignKeys.length, 1);
    assert.equal(dry.issues.invalidUuids.length, 1);
    assert.equal(dry.issues.aliasCycles.length, 1);
    assert.deepEqual(
      detectAliasCycles([
        { old_id: "x", current_id: "y" },
        { old_id: "y", current_id: "z" },
        { old_id: "z", current_id: "x" },
      ]).length,
      1,
    );

    await assert.rejects(
      () =>
        runRebuildAdminFromTurso({
          argv: ["--apply", "--confirm-target=HIKARI_ADMIN_DATABASE_URL"],
          tursoClientOverride: turso,
          adminClientOverride: adapter,
          logger: noopLogger,
        }),
      /BLOQUEIO FAIL-CLOSED/,
    );
  } finally {
    turso.close();
    await pg.close();
  }
});

test("ausência de coluna opcional show_in_recent (Turso v5) usa false conservador com aviso", async () => {
  const turso = await createMemoryTurso({ includeShowInRecent: false });
  const { pg, adapter } = await createMemoryAdminPg();
  try {
    await seedValidTursoCatalog(turso, { includeShowInRecent: false });
    const dry = await runRebuildAdminFromTurso({
      argv: ["--dry-run"],
      tursoClientOverride: turso,
      adminClientOverride: adapter,
      logger: noopLogger,
    });
    assert.equal(dry.safeToRebuild, true);
    assert.deepEqual(dry.missingOptionalColumns.catalog_anime, ["show_in_recent"]);
    assert.equal(dry.issues.warnings.length >= 1, true);

    await runRebuildAdminFromTurso({
      argv: ["--apply", "--confirm-target=HIKARI_ADMIN_DATABASE_URL"],
      tursoClientOverride: turso,
      adminClientOverride: adapter,
      logger: noopLogger,
    });
    const row = (await pg.query(`SELECT "show_in_recent" FROM "catalog_anime" WHERE "id" = 'anime-1'`)).rows[0];
    assert.equal(row.show_in_recent, false);
  } finally {
    turso.close();
    await pg.close();
  }
});

test("falha durante transação executa ROLLBACK e não deixa gravações parciais", async () => {
  const turso = await createMemoryTurso();
  const { pg, adapter } = await createMemoryAdminPg();
  try {
    await seedValidTursoCatalog(turso);
    let injectedFailure = false;
    const flakyAdminAdapter = {
      async query(text, params = []) {
        if (!injectedFailure && /INSERT INTO public\."catalog_episode"/i.test(text)) {
          injectedFailure = true;
          throw new Error("falha simulada na transação");
        }
        return adapter.query(text, params);
      },
      release() {},
    };

    await assert.rejects(
      () =>
        runRebuildAdminFromTurso({
          argv: ["--apply", "--confirm-target=HIKARI_ADMIN_DATABASE_URL"],
          tursoClientOverride: turso,
          adminClientOverride: flakyAdminAdapter,
          logger: noopLogger,
        }),
      /falha simulada na transação/,
    );

    const animeCount = (await pg.query(`SELECT count(*)::int AS total FROM "catalog_anime"`)).rows[0].total;
    const seasonCount = (await pg.query(`SELECT count(*)::int AS total FROM "catalog_season"`)).rows[0].total;
    const epCount = (await pg.query(`SELECT count(*)::int AS total FROM "catalog_episode"`)).rows[0].total;
    assert.equal(animeCount, 0);
    assert.equal(seasonCount, 0);
    assert.equal(epCount, 0);
  } finally {
    turso.close();
    await pg.close();
  }
});

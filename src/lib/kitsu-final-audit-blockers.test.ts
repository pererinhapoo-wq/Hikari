import assert from "node:assert/strict";
import test from "node:test";
import { createClient, type Client } from "@libsql/client/node";
import {
  ImportIncompleteError,
  createTransactionalClientProxy,
  runKitsuFourDbImport,
} from "@/lib/kitsu-import/importer.server";
import { KitsuApiClient } from "@/lib/kitsu-import/kitsu-client.server";
import { mapKitsuAnimeBundle } from "@/lib/kitsu-import/mapper";
import { reassociatePlaybackSnapshot } from "@/lib/kitsu-import/playback-preservation.server";
import {
  ALL_MANAGED_TURSO_DBS,
  BackupRequiredError,
  ReconciliationConflictError,
  TransactionRequiredError,
  buildFourDbBackupAndRecoveryPlan,
  replaceFourDbContent,
  validateFourDbBackupManifest,
  type FourDbBackupManifest,
} from "@/lib/kitsu-import/replace-content.server";
import type { KitsuImportCheckpoint } from "@/lib/kitsu-import/types";
import { ensureTursoEntitiesSchema } from "@/lib/turso-entities-schema.server";
import { resetTursoCatalogReadinessCacheForTests } from "@/lib/turso-catalog-config";
import { TURSO_CATALOG_PRIMARY_MIGRATIONS } from "@/lib/turso-schema.server";

const VALID_SHA256 = "a".repeat(64);

function makeValidBackupManifest(overrides?: Partial<FourDbBackupManifest>): FourDbBackupManifest {
  const now = new Date().toISOString();
  return {
    version: 1,
    createdAt: now,
    backupCreationProcedure: "Snapshot/dump consistente dos 4 bancos em janela somente leitura.",
    integrityValidationProcedure: "Revalidação SHA-256 + restauração temporária + conferência de contagens.",
    recoveryProcedure: "Restauração individual por banco a partir do manifesto do lote.",
    crossDatabaseConsistencyStrategy: "Ordem primários -> public-read e bloqueio em conflito/incompletude.",
    partialCommitRecoveryProcedure: "Rollback do banco com falha e restauração dos bancos já confirmados.",
    publicReadIsolationStrategy: "hikari-public-read permanece intocado se qualquer banco primário falhar.",
    entries: ALL_MANAGED_TURSO_DBS.map((db) => ({
      db,
      createdAt: now,
      location: `backups/lote-test/${db}.sql`,
      checksum: VALID_SHA256,
      integrityVerified: true,
      restoreEvidenceLocation: `backups/lote-test/${db}.restore.json`,
      restoreEvidenceChecksum: VALID_SHA256,
      restoreVerifiedAt: now,
      restoreValidationId: `restore-test-${db}`,
      rowCounts: { _turso_migrations: 1 },
      restoreCommandOrProcedure: `turso db shell ${db} < backups/lote-test/${db}.sql`,
    })),
    ...overrides,
  };
}

async function createCatalogDb(): Promise<Client> {
  const db = createClient({ url: ":memory:" });
  await db.execute(`CREATE TABLE "_turso_migrations" (
    "version" INTEGER NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "applied_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  )`);
  for (const m of TURSO_CATALOG_PRIMARY_MIGRATIONS) {
    for (const stmt of m.statements) await db.execute(stmt);
    await db.execute({
      sql: 'INSERT INTO "_turso_migrations" ("version", "name") VALUES (?, ?)',
      args: [m.version, m.name],
    });
  }
  return db;
}

async function createEntitiesDb(): Promise<Client> {
  const db = createClient({ url: ":memory:" });
  await ensureTursoEntitiesSchema({ clientOverride: db });
  return db;
}

async function createEpisodesDb(): Promise<Client> {
  const db = createClient({ url: ":memory:" });
  const stmts = [
    `CREATE TABLE "_turso_migrations" (
      "version" INTEGER NOT NULL PRIMARY KEY,
      "name" TEXT NOT NULL,
      "applied_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    )`,
    `CREATE TABLE "catalog_season" (
      "animeId" TEXT NOT NULL,
      "number" INTEGER NOT NULL,
      "title" TEXT,
      "position" INTEGER NOT NULL DEFAULT 0,
      "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      PRIMARY KEY ("animeId", "number")
    )`,
    `CREATE TABLE "catalog_episode" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "animeId" TEXT NOT NULL,
      "seasonNumber" INTEGER NOT NULL DEFAULT 1,
      "number" INTEGER NOT NULL,
      "title" TEXT,
      "duration" TEXT,
      "synopsis" TEXT,
      "videoUrl" TEXT,
      "videoUrl2" TEXT,
      "videoUrl3" TEXT,
      "videoUrl4" TEXT,
      "videoUrl5" TEXT,
      "audio" TEXT CHECK ("audio" IS NULL OR "audio" IN ('sub', 'dub')),
      "opening_start_seconds" INTEGER,
      "opening_end_seconds" INTEGER,
      "badge_lancamento" INTEGER NOT NULL DEFAULT 0 CHECK ("badge_lancamento" IN (0, 1)),
      "badge_novo" INTEGER NOT NULL DEFAULT 0 CHECK ("badge_novo" IN (0, 1)),
      "badge_final" INTEGER NOT NULL DEFAULT 0 CHECK ("badge_final" IN (0, 1)),
      "published" INTEGER NOT NULL DEFAULT 1 CHECK ("published" IN (0, 1)),
      "publishedAt" TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      UNIQUE ("animeId", "seasonNumber", "number")
    )`,
    `CREATE TABLE "episode_sources" (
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
      "created_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    )`,
    `CREATE TABLE "turso_sync_state" (
      "entity" TEXT NOT NULL PRIMARY KEY,
      "cursor_ts" TEXT,
      "cursor_id" TEXT,
      "status" TEXT NOT NULL DEFAULT 'idle',
      "last_run_started_at" TEXT,
      "last_run_finished_at" TEXT,
      "total_inserted" INTEGER NOT NULL DEFAULT 0,
      "total_updated" INTEGER NOT NULL DEFAULT 0,
      "total_skipped" INTEGER NOT NULL DEFAULT 0,
      "total_failed" INTEGER NOT NULL DEFAULT 0,
      "last_error" TEXT,
      "updated_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    )`,
    `CREATE INDEX "catalog_season_anime_position_idx" ON "catalog_season" ("animeId", "position")`,
    `CREATE INDEX "catalog_episode_animeId_idx" ON "catalog_episode" ("animeId")`,
    `CREATE INDEX "catalog_episode_published_recent_idx" ON "catalog_episode" ("published", "publishedAt" DESC, "createdAt" DESC)`,
    `CREATE INDEX "catalog_episode_updated_id_idx" ON "catalog_episode" ("updatedAt", "id")`,
    `CREATE INDEX "catalog_episode_pub_anime_order_idx" ON "catalog_episode" ("published", "animeId", "seasonNumber", "number")`,
    `CREATE INDEX "catalog_episode_pub_jday_anime_idx" ON "catalog_episode" ("published", substr("publishedAt", 1, 10), "animeId")`,
    `CREATE INDEX "episode_sources_ep" ON "episode_sources" ("episode_id", "priority")`,
    `CREATE INDEX "episode_sources_ep_lang_prio_idx" ON "episode_sources" ("episode_id", "lang", "priority", "created_at")`,
    `CREATE UNIQUE INDEX "episode_sources_ep_prov_lang_url_uidx" ON "episode_sources" ("episode_id", "provider", "lang", "url_path") WHERE "url_path" IS NOT NULL AND "url_path" <> ''`,
    `CREATE INDEX "episode_sources_ep_lang_status_idx" ON "episode_sources" ("episode_id", "lang", "status")`,
    `INSERT INTO "_turso_migrations" ("version", "name") VALUES (1, '0001_turso_public_catalog_core')`,
    `INSERT INTO "_turso_migrations" ("version", "name") VALUES (2, '0002_turso_public_catalog_indexes')`,
    `INSERT INTO "_turso_migrations" ("version", "name") VALUES (3, '0003_turso_catalog_additional_indexes')`,
  ];
  for (const s of stmts) await db.execute(s);
  return db;
}

async function createPublicReadDb(): Promise<Client> {
  const db = createClient({ url: ":memory:" });
  const stmts = [
    `CREATE TABLE "_turso_migrations" (
      "version" INTEGER NOT NULL PRIMARY KEY,
      "name" TEXT NOT NULL,
      "applied_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    )`,
    `CREATE TABLE "public_anime_projection" (
      "anime_id" TEXT NOT NULL PRIMARY KEY,
      "title" TEXT NOT NULL,
      "title_romaji" TEXT,
      "title_english" TEXT,
      "title_native" TEXT,
      "cover" TEXT,
      "banner" TEXT,
      "synopsis" TEXT,
      "format" TEXT,
      "status" TEXT,
      "episodes_count" INTEGER,
      "year" INTEGER,
      "season" TEXT,
      "genres" TEXT NOT NULL DEFAULT '[]',
      "score" INTEGER,
      "popularity" INTEGER,
      "trending" INTEGER,
      "hidden" INTEGER NOT NULL DEFAULT 0 CHECK ("hidden" IN (0, 1)),
      "archived_at" TEXT,
      "country_of_origin" TEXT,
      "duplicate_of_id" TEXT,
      "published_episode_count" INTEGER NOT NULL DEFAULT 0,
      "first_episode_published_at" TEXT,
      "latest_episode_published_at" TEXT,
      "updated_at" TEXT
    )`,
    `CREATE TABLE "public_episode_projection" (
      "episode_id" TEXT NOT NULL PRIMARY KEY,
      "anime_id" TEXT NOT NULL,
      "season_number" INTEGER NOT NULL,
      "episode_number" INTEGER NOT NULL,
      "title" TEXT,
      "audio" TEXT CHECK ("audio" IS NULL OR "audio" IN ('sub', 'dub')),
      "published" INTEGER NOT NULL DEFAULT 1 CHECK ("published" IN (0, 1)),
      "published_at" TEXT,
      "badge_lancamento" INTEGER NOT NULL DEFAULT 0 CHECK ("badge_lancamento" IN (0, 1)),
      "badge_novo" INTEGER NOT NULL DEFAULT 0 CHECK ("badge_novo" IN (0, 1)),
      "badge_final" INTEGER NOT NULL DEFAULT 0 CHECK ("badge_final" IN (0, 1)),
      "source_count" INTEGER NOT NULL DEFAULT 0,
      "has_playable_source" INTEGER NOT NULL DEFAULT 0 CHECK ("has_playable_source" IN (0, 1)),
      "updated_at" TEXT
    )`,
    `CREATE TABLE "public_anime_alias_projection" (
      "old_id" TEXT NOT NULL PRIMARY KEY,
      "current_id" TEXT,
      "anilist_id" INTEGER,
      "mal_id" INTEGER,
      "kitsu_id" INTEGER,
      "title_norm" TEXT,
      "format" TEXT,
      "year" INTEGER,
      "is_dubbed" INTEGER NOT NULL DEFAULT 0 CHECK ("is_dubbed" IN (0, 1))
    )`,
    `CREATE INDEX "public_anime_projection_popularity_idx" ON "public_anime_projection" ("popularity" DESC)`,
    `CREATE INDEX "public_anime_projection_trending_idx" ON "public_anime_projection" ("trending" DESC)`,
    `CREATE INDEX "public_anime_projection_season_year_idx" ON "public_anime_projection" ("season", "year")`,
    `CREATE INDEX "public_anime_projection_updated_idx" ON "public_anime_projection" ("updated_at" DESC, "anime_id")`,
    `CREATE INDEX "public_episode_projection_anime_order_idx" ON "public_episode_projection" ("anime_id", "season_number", "episode_number")`,
    `CREATE INDEX "public_episode_projection_recent_idx" ON "public_episode_projection" ("published", "published_at" DESC, "episode_id")`,
    `CREATE INDEX "public_episode_projection_playable_idx" ON "public_episode_projection" ("anime_id", "published", "has_playable_source")`,
    `CREATE INDEX "public_anime_alias_projection_current_idx" ON "public_anime_alias_projection" ("current_id")`,
    `CREATE INDEX "public_anime_alias_projection_anilist_idx" ON "public_anime_alias_projection" ("anilist_id")`,
    `CREATE INDEX "public_anime_alias_projection_mal_idx" ON "public_anime_alias_projection" ("mal_id")`,
    `CREATE INDEX "public_anime_alias_projection_kitsu_idx" ON "public_anime_alias_projection" ("kitsu_id")`,
    `INSERT INTO "_turso_migrations" ("version", "name") VALUES (1, '0001_public_read_projection')`,
  ];
  for (const s of stmts) await db.execute(s);
  return db;
}

function makeSampleBundle(kitsuId: number, opts?: { title?: string; cover?: string | null; synopsis?: string | null; genres?: string[]; malId?: number | null }) {
  return mapKitsuAnimeBundle({
    anime: {
      id: String(kitsuId),
      type: "anime",
      attributes: {
        canonicalTitle: opts?.title ?? `Anime ${kitsuId}`,
        titles: { en_jp: opts?.title ?? `Anime ${kitsuId}` },
        synopsis: opts?.synopsis !== undefined ? opts.synopsis : `Sinopse Kitsu ${kitsuId}`,
        subtype: "TV",
        status: "finished",
        startDate: "2020-01-01",
        posterImage: opts?.cover ? { large: opts.cover } : null,
      },
      relationships: {
        categories: {
          data: (opts?.genres ?? []).map((_, idx) => ({ id: `cat-${kitsuId}-${idx}`, type: "categories" })),
        },
        mappings: {
          data: opts?.malId ? [{ id: `map-${kitsuId}`, type: "mappings" }] : [],
        },
      },
    },
    animeIncluded: [
      ...(opts?.genres ?? []).map((g, idx) => ({ id: `cat-${kitsuId}-${idx}`, type: "categories", attributes: { title: g } })),
      ...(opts?.malId ? [{ id: `map-${kitsuId}`, type: "mappings", attributes: { externalSite: "myanimelist/anime", externalId: String(opts.malId) } }] : []),
    ],
    charactersData: [
      {
        id: `ac-${kitsuId}`,
        type: "animeCharacters",
        attributes: { role: "main" },
        relationships: { character: { data: { id: `ch-${kitsuId}`, type: "characters" } } },
      },
    ],
    charactersIncluded: [
      { id: `ch-${kitsuId}`, type: "characters", attributes: { canonicalName: `Hero ${kitsuId}` } },
    ],
    episodesData: [
      { id: `ep-${kitsuId}-1`, type: "episodes", attributes: { number: 1, canonicalTitle: "Ep 1" } },
    ],
  });
}

function runKitsuFourDbImportWithVerifiedTestBackup(
  options: Parameters<typeof runKitsuFourDbImport>[0],
) {
  return runKitsuFourDbImport({
    ...options,
    backupManifest: makeValidBackupManifest(),
    backupFilesVerified: true,
  });
}

test("Bloqueio 1: reconciliação preserva registros, aliases, personagens, relações e fontes exclusivas do Hikari e não sobrescreve campos próprios com null", async () => {
  const catalog = await createCatalogDb();
  const entities = await createEntitiesDb();
  const episodes = await createEpisodesDb();
  const publicRead = await createPublicReadDb();

  // Anime exclusivo do Hikari (ausente no Kitsu) + alias exclusivo + personagem/relação exclusivos + fonte
  await catalog.execute(
    `INSERT INTO "catalog_anime" ("id", "title", "kitsuId", "genres", "hidden")
     VALUES ('hikari-exclusive-1', 'Obra Exclusiva Hikari', NULL, '["Original"]', 1)`,
  );
  await catalog.execute(
    `INSERT INTO "anime_alias" ("anime_id", "alias", "alias_norm")
     VALUES ('hikari-exclusive-1', 'Alias Exclusivo', 'alias exclusivo')`,
  );
  await catalog.execute(
    `INSERT INTO "catalog_anime_id_alias" ("old_id", "current_id", "title_norm")
     VALUES ('old-hikari-1', 'hikari-exclusive-1', 'obra exclusiva hikari')`,
  );
  // Anime existente correspondente a kitsuId=10 com metadados próprios preenchidos e hidden=1
  await catalog.execute(
    `INSERT INTO "catalog_anime" ("id", "title", "kitsuId", "cover", "synopsis", "genres", "hidden", "malId")
     VALUES ('legacy-kitsu-10', 'Titulo Proprio Hikari', 10, 'https://cdn.hikari/capa.jpg', 'Sinopse propria revisada', '["Acao","Sci-Fi"]', 1, 100)`,
  );

  await entities.execute(
    `INSERT INTO "catalog_character" ("id", "name", "description")
     VALUES ('hikari-char-only', 'Personagem Exclusivo', 'Descricao Hikari')`,
  );
  await entities.execute(
    `INSERT INTO "anime_character" ("animeId", "characterId", "role")
     VALUES ('hikari-exclusive-1', 'hikari-char-only', 'main')`,
  );
  await entities.execute(
    `INSERT INTO "catalog_person" ("id", "name") VALUES ('hikari-person-only', 'Dublador Exclusivo')`,
  );
  await entities.execute(
    `INSERT INTO "character_voice_actor" ("animeId", "characterId", "personId", "language")
     VALUES ('hikari-exclusive-1', 'hikari-char-only', 'hikari-person-only', 'pt_BR')`,
  );

  await episodes.execute(
    `INSERT INTO "catalog_season" ("animeId", "number", "title", "position")
     VALUES ('hikari-exclusive-1', 1, 'Temporada Unica Hikari', 0)`,
  );
  await episodes.execute(
    `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "videoUrl", "audio", "opening_start_seconds", "published")
     VALUES ('hikari-ep-only', 'hikari-exclusive-1', 1, 1, 'Ep Exclusivo', 'https://player.hikari/ep.m3u8', 'dub', 90, 1)`,
  );
  await episodes.execute(
    `INSERT INTO "episode_sources" ("id", "episode_id", "provider", "lang", "url_path", "status")
     VALUES ('hikari-src-only', 'hikari-ep-only', 'hikari', 'dub', '/ep.m3u8', 'active')`,
  );

  // Incoming Kitsu bundle para kitsuId=10 COM cover=null, synopsis=null, genres=[]
  // + novo anime kitsuId=20
  const incoming10 = makeSampleBundle(10, {
    title: "Kitsu Title",
    cover: null,
    synopsis: null,
    genres: [],
    malId: 100,
  });
  const incoming20 = makeSampleBundle(20, { title: "Novo Anime Kitsu" });

  // DRY-RUN estritamente somente leitura com todas as 6 categorias separadas
  const dryReport = await replaceFourDbContent(
    { catalog, entities, episodes, publicRead },
    {
      dryRun: true,
      incomingBundles: [incoming10, incoming20],
    },
  );
  assert.equal(dryReport.mode, "DRY_RUN");
  assert.equal(dryReport.strategy, "safe_reconciliation");
  assert.equal(dryReport.totalRowsDeleted, 0);
  assert.ok(dryReport.reconciliation.counts.toUpdate > 0);
  assert.ok(dryReport.reconciliation.counts.newRecords > 0);
  assert.ok(dryReport.reconciliation.counts.preservedHikariExclusive > 0);
  assert.ok(dryReport.reconciliation.counts.unreconstructableRelations > 0);
  assert.equal(dryReport.reconciliation.counts.ambiguous, 0);
  assert.equal(dryReport.reconciliation.counts.identifierConflicts, 0);

  // EXECUTE com manifesto de backup válido
  const execReport = await replaceFourDbContent(
    { catalog, entities, episodes, publicRead },
    {
      dryRun: false,
      confirm: true,
      targetConfirm: "FOUR_DBS",
      incomingBundles: [incoming10, incoming20],
      backupManifest: makeValidBackupManifest(),
      backupFilesVerified: true,
    },
  );
  assert.equal(execReport.mode, "EXECUTE");
  assert.equal(execReport.haltedOnError, false);
  assert.equal(execReport.totalRowsDeleted, 0);

  // Verificar que TUDO exclusivo do Hikari permaneceu intacto
  assert.equal(
    Number((await catalog.execute(`SELECT COUNT(*) AS c FROM "catalog_anime" WHERE "id" = 'hikari-exclusive-1'`)).rows[0]?.c),
    1,
  );
  assert.equal(
    Number((await catalog.execute(`SELECT COUNT(*) AS c FROM "anime_alias" WHERE "anime_id" = 'hikari-exclusive-1'`)).rows[0]?.c),
    1,
  );
  assert.equal(
    Number((await catalog.execute(`SELECT COUNT(*) AS c FROM "catalog_anime_id_alias" WHERE "old_id" = 'old-hikari-1'`)).rows[0]?.c),
    1,
  );
  assert.equal(
    Number((await entities.execute(`SELECT COUNT(*) AS c FROM "catalog_character" WHERE "id" = 'hikari-char-only'`)).rows[0]?.c),
    1,
  );
  assert.equal(
    Number((await entities.execute(`SELECT COUNT(*) AS c FROM "anime_character" WHERE "characterId" = 'hikari-char-only'`)).rows[0]?.c),
    1,
  );
  assert.equal(
    Number((await entities.execute(`SELECT COUNT(*) AS c FROM "character_voice_actor" WHERE "personId" = 'hikari-person-only'`)).rows[0]?.c),
    1,
  );
  assert.equal(
    Number((await episodes.execute(`SELECT COUNT(*) AS c FROM "episode_sources" WHERE "id" = 'hikari-src-only'`)).rows[0]?.c),
    1,
  );

  // Verificar que ID existente (legacy-kitsu-10) foi preservado e campos próprios NÃO foram sobrescritos por null/[]
  const preservedRow = (
    await catalog.execute(
      `SELECT "id", "title", "cover", "synopsis", "genres", "hidden" FROM "catalog_anime" WHERE "kitsuId" = 10`,
    )
  ).rows[0] as Record<string, unknown>;
  assert.equal(preservedRow.id, "legacy-kitsu-10");
  assert.equal(preservedRow.title, "Titulo Proprio Hikari");
  assert.equal(preservedRow.cover, "https://cdn.hikari/capa.jpg");
  assert.equal(preservedRow.synopsis, "Sinopse propria revisada");
  assert.equal(preservedRow.genres, '["Acao","Sci-Fi"]');
  assert.equal(Number(preservedRow.hidden), 1);

  // Novo anime kitsu-20 inserido com segurança
  assert.equal(
    Number((await catalog.execute(`SELECT COUNT(*) AS c FROM "catalog_anime" WHERE "id" = 'kitsu-20'`)).rows[0]?.c),
    1,
  );

  await Promise.all([catalog.close(), entities.close(), episodes.close(), publicRead.close()]);
});

test("Bloqueio 1: conflito de identificadores e episódio ambíguo bloqueiam operação sem alterar registros", async () => {
  const catalog = await createCatalogDb();
  const entities = await createEntitiesDb();
  const episodes = await createEpisodesDb();
  const publicRead = await createPublicReadDb();

  // Conflito: kitsu-77 já vinculado a kitsuId=999
  await catalog.execute(
    `INSERT INTO "catalog_anime" ("id", "title", "kitsuId", "genres")
     VALUES ('kitsu-77', 'Outro Anime', 999, '[]')`,
  );

  const conflictingBundle = makeSampleBundle(77, { title: "Kitsu 77" });

  const dry = await replaceFourDbContent(
    { catalog, entities, episodes, publicRead },
    { dryRun: true, incomingBundles: [conflictingBundle] },
  );
  assert.ok(dry.reconciliation.counts.identifierConflicts >= 1);

  await assert.rejects(
    () =>
      replaceFourDbContent(
        { catalog, entities, episodes, publicRead },
        {
          dryRun: false,
          confirm: true,
          targetConfirm: "FOUR_DBS",
          incomingBundles: [conflictingBundle],
          backupManifest: makeValidBackupManifest(),
      backupFilesVerified: true,
        },
      ),
    (err: unknown) => {
      assert.ok(err instanceof ReconciliationConflictError);
      assert.ok(err.conflicts.length >= 1);
      return true;
    },
  );

  // Registro conflitante permaneceu intacto
  const intact = await catalog.execute(
    `SELECT "title", "kitsuId" FROM "catalog_anime" WHERE "id" = 'kitsu-77'`,
  );
  assert.equal(intact.rows[0]?.title, "Outro Anime");
  assert.equal(Number(intact.rows[0]?.kitsuId), 999);

  // Episódio ambíguo continua bloqueado na reassociação
  await episodes.execute(
    `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "published")
     VALUES ('ep-amb-1', 'anime-a', 1, 1, 'Ep A', 1)`,
  );
  await episodes.execute(
    `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "published")
     VALUES ('ep-amb-2', 'anime-b', 1, 1, 'Ep B', 1)`,
  );
  const ambigCatalogProxy = new Proxy(catalog, {
    get(target, prop, receiver) {
      if (prop === "execute") {
        return async (stmt: string | { sql: string; args?: unknown[] }) => {
          const sql = typeof stmt === "string" ? stmt : stmt.sql;
          if (sql.trim() === 'SELECT "id", "kitsuId" FROM "catalog_anime"') {
            return {
              columns: ["id", "kitsuId"],
              columnTypes: ["TEXT", "INTEGER"],
              rows: [
                { id: "anime-a", kitsuId: 55 },
                { id: "anime-b", kitsuId: 55 },
              ],
              rowsAffected: 0,
              lastInsertRowid: undefined,
            };
          }
          return target.execute(stmt as Parameters<Client["execute"]>[0]);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  const reassoc = await reassociatePlaybackSnapshot(
    {
      capturedAt: new Date().toISOString(),
      episodes: [
        {
          id: "ep-amb-1",
          animeId: "anime-a",
          seasonNumber: 1,
          number: 1,
          title: "Ep A",
          videoUrl: "https://cdn.hikari/a.m3u8",
          videoUrl2: null,
          videoUrl3: null,
          videoUrl4: null,
          videoUrl5: null,
          audio: "sub",
          opening_start_seconds: null,
          opening_end_seconds: null,
          badge_lancamento: 0,
          badge_novo: 0,
          badge_final: 0,
          published: 1,
          publishedAt: null,
          kitsuId: 55,
          malId: null,
          anilistId: null,
        },
      ],
      sources: [
        {
          id: "src-amb",
          episode_id: "ep-amb-1",
          provider: "hikari",
          external_id: "",
          lang: "sub",
          quality: null,
          priority: 0,
          status: "active",
          url_path: "/a.m3u8",
          page_url: null,
          direct_url: null,
        },
      ],
      totalPlayableUrls: 1,
    },
    { episodesClient: episodes, catalogClient: ambigCatalogProxy, dryRun: false },
  );
  assert.equal(reassoc.ok, false);
  assert.ok(reassoc.ambiguousMatches.length >= 1);

  await Promise.all([catalog.close(), entities.close(), episodes.close(), publicRead.close()]);
});

test("Bloqueio 2: paginação completa processa anime; truncada ou com falha bloqueia checkpoint, retomada e Public Read", async () => {
  const catalog = await createCatalogDb();
  const entities = await createEntitiesDb();
  const episodes = await createEpisodesDb();
  const publicRead = await createPublicReadDb();
  resetTursoCatalogReadinessCacheForTests();

  // A chamada direta ao importador também não pode contornar o gate do CLI.
  await assert.rejects(
    () => runKitsuFourDbImport({
      dryRun: false,
      confirm: true,
      dbClients: { catalog, entities, episodes, publicRead },
    }),
    /backup.*não verificados/i,
  );

  const makeFetch = (mode: "complete_with_retry" | "truncated_episodes" | "fail_episodes") => {
    let retriedOnce = false;
    return (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const path = new URL(url).pathname;

      if (path === "/api/edge/anime") {
        return Response.json({
          data: [
            {
              id: "1",
              type: "anime",
              attributes: { canonicalTitle: "Bebop", subtype: "TV", status: "finished" },
            },
          ],
          included: [],
          links: { next: null },
        });
      }
      if (path === "/api/edge/anime/1/characters" || path === "/api/edge/anime/1/staff" || path === "/api/edge/anime/1/productions") {
        return Response.json({ data: [], included: [], links: { next: null } });
      }
      if (path === "/api/edge/anime/1/episodes") {
        if (mode === "fail_episodes") {
          return new Response("Internal Error", { status: 500 });
        }
        if (mode === "truncated_episodes") {
          return Response.json({
            data: [{ id: "e1", type: "episodes", attributes: { number: 1, canonicalTitle: "Ep 1" } }],
            links: { next: "https://kitsu.io/api/edge/anime/1/episodes?page[offset]=20" },
          });
        }
        if (mode === "complete_with_retry" && !retriedOnce) {
          retriedOnce = true;
          return new Response("Too Many Requests", { status: 429, headers: { "Retry-After": "0" } });
        }
        return Response.json({
          data: [{ id: "e1", type: "episodes", attributes: { number: 1, canonicalTitle: "Ep 1" } }],
          links: { next: null },
        });
      }
      return new Response("Not found", { status: 404 });
    }) as typeof fetch;
  };

  // 1) Paginação truncada NÃO avança checkpoint, NÃO retorna sucesso, NÃO reconstrói Public Read
  let truncCheckpoint: KitsuImportCheckpoint | null = null;
  const truncClient = new KitsuApiClient({
    fetchImpl: makeFetch("truncated_episodes"),
    minDelayMs: 0,
    maxPagesPerResource: 1,
    sleepImpl: async () => {},
  });
  await assert.rejects(
    () =>
      runKitsuFourDbImportWithVerifiedTestBackup({
        dryRun: false,
        confirm: true,
        kitsuClient: truncClient,
        dbClients: { catalog, entities, episodes, publicRead },
        onCheckpoint: (cp) => {
          truncCheckpoint = JSON.parse(JSON.stringify(cp)) as KitsuImportCheckpoint;
        },
      }),
    (err: unknown) => {
      assert.ok(err instanceof ImportIncompleteError);
      assert.equal(err.report.ok, false);
      assert.equal(err.report.completed, false);
      assert.equal(err.report.animesProcessed, 0);
      assert.equal(err.report.animesPending, 1);
      assert.equal(err.report.animesWithTruncatedPagination, 1);
      assert.equal(err.report.publicReadReconciled, false);
      return true;
    },
  );
  assert.ok(truncCheckpoint);
  assert.equal((truncCheckpoint as KitsuImportCheckpoint).completed, false);
  assert.equal((truncCheckpoint as KitsuImportCheckpoint).processedAnimeIds.includes("kitsu-1"), false);
  assert.equal((truncCheckpoint as KitsuImportCheckpoint).incompleteAnimeIds?.length, 1);
  assert.equal(
    Number((await publicRead.execute(`SELECT COUNT(*) AS c FROM "public_anime_projection"`)).rows[0]?.c),
    0,
  );

  // 2) Falha persistente de página NÃO avança checkpoint e contabiliza unrecoveredFailures
  let failCheckpoint: KitsuImportCheckpoint | null = null;
  const failClient = new KitsuApiClient({
    fetchImpl: makeFetch("fail_episodes"),
    minDelayMs: 0,
    maxRetries: 1,
    baseBackoffMs: 1,
    sleepImpl: async () => {},
  });
  await assert.rejects(
    () =>
      runKitsuFourDbImportWithVerifiedTestBackup({
        dryRun: false,
        confirm: true,
        kitsuClient: failClient,
        dbClients: { catalog, entities, episodes, publicRead },
        onCheckpoint: (cp) => {
          failCheckpoint = JSON.parse(JSON.stringify(cp)) as KitsuImportCheckpoint;
        },
      }),
    (err: unknown) => {
      assert.ok(err instanceof ImportIncompleteError);
      assert.equal(err.report.ok, false);
      assert.equal(err.report.completed, false);
      assert.equal(err.report.animesPending, 1);
      assert.ok(err.report.unrecoveredFailures >= 1);
      assert.equal(err.report.publicReadReconciled, false);
      return true;
    },
  );
  assert.equal((failCheckpoint as unknown as KitsuImportCheckpoint).processedAnimeIds.includes("kitsu-1"), false);

  // 3) Retomada com checkpoint contendo kitsu-1 incompleto REPROCESSA o anime e conclui quando todas as páginas carregam!
  // (Simula inclusive caso em que kitsu-1 tivesse ficado indevidamente em processedAnimeIds junto de incompleteAnimeIds)
  const retryClient = new KitsuApiClient({
    fetchImpl: makeFetch("complete_with_retry"),
    minDelayMs: 0,
    maxRetries: 2,
    baseBackoffMs: 1,
    sleepImpl: async () => {},
  });
  const resumed = await runKitsuFourDbImportWithVerifiedTestBackup({
    dryRun: false,
    confirm: true,
    kitsuClient: retryClient,
    dbClients: { catalog, entities, episodes, publicRead },
    initialCheckpoint: {
      version: 1,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nextPageUrl: null,
      pagesCompleted: 0,
      processedAnimeIds: ["kitsu-1"],
      incompleteAnimeIds: [
        { kitsuId: 1, canonicalId: "kitsu-1", reasons: ["truncated_pagination:episodes"] },
      ],
      completed: false,
    },
  });
  assert.equal(resumed.ok, true);
  assert.equal(resumed.completed, true);
  assert.equal(resumed.animesProcessed, 1);
  assert.equal(resumed.animesSkippedFromCheckpoint, 0);
  assert.equal(resumed.animesPending, 0);
  assert.equal(resumed.animesWithTruncatedPagination, 0);
  assert.equal(resumed.recoveredFailures, 1);
  assert.equal(resumed.unrecoveredFailures, 0);
  assert.ok(resumed.pagesFetched >= 5);
  assert.equal(resumed.publicReadReconciled, true);

  await Promise.all([catalog.close(), entities.close(), episodes.close(), publicRead.close()]);
});

test("Bloqueio 3: transações obrigatórias, bloqueio sem backup validado, rollback e proteção de Public Read", async () => {
  const catalog = await createCatalogDb();
  const entities = await createEntitiesDb();
  const episodes = await createEpisodesDb();
  const publicRead = await createPublicReadDb();

  // Plano de recuperação é explícito e não afirma atomicidade distribuída
  const plan = buildFourDbBackupAndRecoveryPlan();
  assert.equal(plan.crossDatabaseAtomicitySupported, false);
  assert.deepEqual(plan.requiredDatabases, [...ALL_MANAGED_TURSO_DBS]);

  // 1) Ausência de backup validado bloqueia EXECUTE
  await assert.rejects(
    () =>
      replaceFourDbContent(
        { catalog, entities, episodes, publicRead },
        { dryRun: false, confirm: true, targetConfirm: "FOUR_DBS" },
      ),
    BackupRequiredError,
  );

  const duplicateManifest = makeValidBackupManifest();
  duplicateManifest.entries.push({ ...duplicateManifest.entries[0]! });
  assert.equal(validateFourDbBackupManifest(duplicateManifest).valid, false);

  // Backup com integridade não verificada também bloqueia EXECUTE
  const unverifiedManifest = makeValidBackupManifest();
  unverifiedManifest.entries[0]!.integrityVerified = false;
  assert.equal(validateFourDbBackupManifest(unverifiedManifest).valid, false);
  await assert.rejects(
    () =>
      replaceFourDbContent(
        { catalog, entities, episodes, publicRead },
        {
          dryRun: false,
          confirm: true,
          targetConfirm: "FOUR_DBS",
          backupManifest: unverifiedManifest,
        },
      ),
    BackupRequiredError,
  );

  // 2) Cliente sem suporte a transaction em UM dos quatro bancos bloqueia TODA a operação antes de começar
  const clientWithoutTx = {
    execute: (stmt: Parameters<Client["execute"]>[0]) => publicRead.execute(stmt),
    close: () => publicRead.close(),
  } as unknown as Client;
  let touchedAnyDb = false;
  await assert.rejects(
    () =>
      replaceFourDbContent(
        { catalog, entities, episodes, publicRead: clientWithoutTx },
        {
          dryRun: false,
          confirm: true,
          targetConfirm: "FOUR_DBS",
          backupManifest: makeValidBackupManifest(),
      backupFilesVerified: true,
          onBeforeReconcileTable: () => {
            touchedAnyDb = true;
          },
        },
      ),
    (err: unknown) => {
      assert.ok(err instanceof TransactionRequiredError);
      assert.deepEqual(err.missingTransactionDbs, ["hikari-public-read"]);
      return true;
    },
  );
  assert.equal(touchedAnyDb, false);

  // 3) Falha durante transação faz rollback no banco e impede publicação de hikari-public-read
  const bundle1 = makeSampleBundle(301, { title: "Anime 301" });
  const partialReport = await replaceFourDbContent(
    { catalog, entities, episodes, publicRead },
    {
      dryRun: false,
      confirm: true,
      targetConfirm: "FOUR_DBS",
      incomingBundles: [bundle1],
      backupManifest: makeValidBackupManifest(),
      backupFilesVerified: true,
      onBeforeCommit: (db) => {
        if (db === "hikari-episodes") {
          throw new Error("Simulated commit failure in hikari-episodes");
        }
      },
    },
  );
  assert.equal(partialReport.crossDatabaseAtomicity, false);
  assert.equal(partialReport.haltedOnError, true);

  const statusMap = Object.fromEntries(partialReport.dbReports.map((r) => [r.db, r.status]));
  assert.equal(statusMap["hikari-catalog"], "committed");
  assert.equal(statusMap["hikari-entities"], "committed");
  assert.equal(statusMap["hikari-episodes"], "rolled_back");
  assert.equal(statusMap["hikari-public-read"], "not_started");

  // hikari-episodes NÃO ficou parcialmente alterado após rollback
  assert.equal(
    Number((await episodes.execute(`SELECT COUNT(*) AS c FROM "catalog_episode"`)).rows[0]?.c),
    0,
  );
  assert.equal(
    Number((await publicRead.execute(`SELECT COUNT(*) AS c FROM "public_anime_projection"`)).rows[0]?.c),
    0,
  );

  // 4) DRY-RUN continua estritamente somente leitura
  const dry = await replaceFourDbContent(
    { catalog, entities, episodes, publicRead },
    { dryRun: true, incomingBundles: [makeSampleBundle(302, { title: "Anime 302" })] },
  );
  assert.equal(dry.mode, "DRY_RUN");
  assert.equal(dry.totalRowsDeleted, 0);
  assert.equal(
    Number((await catalog.execute(`SELECT COUNT(*) AS c FROM "catalog_anime" WHERE "id" = 'kitsu-302'`)).rows[0]?.c),
    0,
  );

  await Promise.all([catalog.close(), entities.close(), episodes.close(), publicRead.close()]);
});


test("Transações do importador: cada batch é atômico e falha não deixa gravações parciais", async () => {
  const db = createClient({ url: ":memory:" });
  await db.execute('CREATE TABLE "transaction_probe" ("id" INTEGER PRIMARY KEY, "value" TEXT NOT NULL)');
  const client = createTransactionalClientProxy(db);

  await assert.rejects(() =>
    client.batch([
      { sql: 'INSERT INTO "transaction_probe" ("id", "value") VALUES (1, "first")' },
      { sql: 'INSERT INTO "missing_table" ("id") VALUES (2)' },
    ], "write"),
  );
  const afterRollback = await db.execute('SELECT COUNT(*) AS count FROM "transaction_probe"');
  assert.equal(Number(afterRollback.rows[0]?.count ?? 0), 0);

  await client.batch([
    { sql: 'INSERT INTO "transaction_probe" ("id", "value") VALUES (3, "committed")' },
  ], "write");
  const afterCommit = await db.execute('SELECT COUNT(*) AS count FROM "transaction_probe"');
  assert.equal(Number(afterCommit.rows[0]?.count ?? 0), 1);
  await db.close();
});

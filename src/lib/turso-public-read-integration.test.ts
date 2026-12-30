import assert from "node:assert/strict";
import test from "node:test";
import { createClient, type Client, type InStatement, type ResultSet } from "@libsql/client/node";
import {
  LATEST_TURSO_PUBLIC_READ_SCHEMA_VERSION,
  TURSO_PUBLIC_READ_EXPECTED_INDEXES,
  isTursoPublicReadSplitEnabled,
  resetTursoCatalogReadinessCacheForTests,
} from "@/lib/turso-catalog-config";
import { TursoError } from "@/lib/turso-catalog";
import {
  buildTursoLocalAnimeById,
  getTursoAnimeSeasons,
  getTursoCatalogAnimeByExternalId,
  getTursoPaginatedPublicEpisodes,
  getTursoPublicCatalogAnimeOptions,
  getTursoPublicCatalogEpisodes,
  getTursoPublishedEpisodes,
  listTursoPublicCatalogAnimes,
  loadTursoCatalogIndexRows,
  queryTursoPublicVisibilityRows,
  resolveTursoAnimeCandidateIds,
  searchTursoCatalogAnimes,
} from "@/lib/turso-catalog-read.server";
import { PUBLIC_READ_FORBIDDEN_COLUMNS } from "@/lib/turso-public-read.server";

function extractSql(stmt: InStatement): string {
  return typeof stmt === "string" ? stmt : stmt.sql;
}

function wrapReadOnlyAuditClient(
  inner: Client,
  recordedSqls: string[],
  label = "hikari-public-read",
): Client {
  return {
    execute: async (stmt: InStatement): Promise<ResultSet> => {
      const sql = extractSql(stmt).trim();
      recordedSqls.push(sql);
      if (/^\s*(INSERT|UPDATE|DELETE|REPLACE|ALTER|DROP|CREATE)\b/i.test(sql)) {
        throw new Error(`Escrita proibida detectada em ${label}: ${sql}`);
      }
      return inner.execute(stmt);
    },
    batch: async (stmts: InStatement[]) => {
      for (const s of stmts) {
        const sql = extractSql(s).trim();
        recordedSqls.push(sql);
        if (/^\s*(INSERT|UPDATE|DELETE|REPLACE|ALTER|DROP|CREATE)\b/i.test(sql)) {
          throw new Error(`Batch de escrita proibido detectado em ${label}: ${sql}`);
        }
      }
      return inner.batch(stmts);
    },
    transaction: inner.transaction.bind(inner),
    executeMultiple: async () => {
      throw new Error(`executeMultiple proibido em ${label}`);
    },
    sync: async () => inner.sync(),
    close: () => inner.close(),
    closed: false,
    protocol: inner.protocol,
    reconnect: inner.reconnect?.bind(inner),
  } as unknown as Client;
}

function createExplodingClient(name: string): Client {
  const fail = () => {
    throw new Error(`Acesso proibido ao banco ${name}`);
  };
  return {
    execute: async () => fail(),
    batch: async () => fail(),
    transaction: async () => fail(),
    executeMultiple: async () => fail(),
    sync: async () => fail(),
    close: () => undefined,
    closed: false,
    protocol: "http",
  } as unknown as Client;
}

async function createSeededPublicReadDb(): Promise<Client> {
  const db = createClient({ url: ":memory:" });
  const statements = [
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
      "season_number" INTEGER NOT NULL DEFAULT 1,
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
    `CREATE INDEX "public_anime_projection_updated_idx" ON "public_anime_projection" ("updated_at" DESC)`,
    `CREATE INDEX "public_episode_projection_anime_order_idx" ON "public_episode_projection" ("anime_id", "season_number", "episode_number")`,
    `CREATE INDEX "public_episode_projection_recent_idx" ON "public_episode_projection" ("published", "published_at" DESC)`,
    `CREATE INDEX "public_episode_projection_playable_idx" ON "public_episode_projection" ("published", "has_playable_source", "published_at" DESC)`,
    `CREATE INDEX "public_anime_alias_projection_current_idx" ON "public_anime_alias_projection" ("current_id")`,
    `CREATE INDEX "public_anime_alias_projection_anilist_idx" ON "public_anime_alias_projection" ("anilist_id")`,
    `CREATE INDEX "public_anime_alias_projection_mal_idx" ON "public_anime_alias_projection" ("mal_id")`,
    `CREATE INDEX "public_anime_alias_projection_kitsu_idx" ON "public_anime_alias_projection" ("kitsu_id")`,
  ];
  for (const sql of statements) {
    await db.execute(sql);
  }
  assert.ok(TURSO_PUBLIC_READ_EXPECTED_INDEXES.length > 0);
  await db.execute({
    sql: `INSERT INTO "_turso_migrations" ("version", "name") VALUES (?, ?)`,
    args: [LATEST_TURSO_PUBLIC_READ_SCHEMA_VERSION, "0001_turso_public_read_projection"],
  });

  // Seed animes:
  // - a-1: visível, TV, AIRING, WINTER 2025, Action/Fantasy, pop 500, com 2 eps publicados (1 dub, 1 sub)
  // - a-2: visível, MOVIE, FINISHED, FALL 2024, Drama, pop 900, com 1 ep publicado não reproduzível
  // - a-3: visível, TV, AIRING, WINTER 2025, Action, pop 300, sem episódios publicados
  // - a-hidden: oculto (não deve aparecer)
  // - a-archived: arquivado (não deve aparecer)
  // - a-cn: origem CN (não deve aparecer)
  await db.batch([
    {
      sql: `INSERT INTO "public_anime_projection" (
        "anime_id", "title", "title_romaji", "title_english", "title_native",
        "cover", "banner", "synopsis", "format", "status", "episodes_count",
        "year", "season", "genres", "score", "popularity", "trending",
        "hidden", "archived_at", "country_of_origin", "duplicate_of_id",
        "published_episode_count", "first_episode_published_at", "latest_episode_published_at", "updated_at"
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        "a-1", "Frieren", "Sousou no Frieren", "Frieren: Beyond Journey's End", "葬送のフリーレン",
        "https://img/frieren-cover.jpg", "https://img/frieren-banner.jpg", "Jornada após derrotar o rei demônio.",
        "TV", "AIRING", 28, 2025, "WINTER", JSON.stringify(["Action", "Fantasy"]), 91, 500, 80,
        0, null, "JP", null,
        2, "2025-01-10T10:00:00.000Z", "2025-01-17T10:00:00.000Z", "2025-01-17T12:00:00.000Z",
      ],
    },
    {
      sql: `INSERT INTO "public_anime_projection" (
        "anime_id", "title", "title_romaji", "title_english", "title_native",
        "cover", "banner", "synopsis", "format", "status", "episodes_count",
        "year", "season", "genres", "score", "popularity", "trending",
        "hidden", "archived_at", "country_of_origin", "duplicate_of_id",
        "published_episode_count", "first_episode_published_at", "latest_episode_published_at", "updated_at"
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        "a-2", "Kimi no Na wa", "Kimi no Na wa", "Your Name", "君の名は。",
        "https://img/yourname.jpg", null, "Dois jovens trocam de corpo.",
        "MOVIE", "FINISHED", 1, 2024, "FALL", JSON.stringify(["Drama", "Romance"]), 88, 900, 60,
        0, null, "JP", null,
        1, "2025-01-12T10:00:00.000Z", "2025-01-12T10:00:00.000Z", "2025-01-12T12:00:00.000Z",
      ],
    },
    {
      sql: `INSERT INTO "public_anime_projection" (
        "anime_id", "title", "title_romaji", "title_english", "title_native",
        "cover", "banner", "synopsis", "format", "status", "episodes_count",
        "year", "season", "genres", "score", "popularity", "trending",
        "hidden", "archived_at", "country_of_origin", "duplicate_of_id",
        "published_episode_count", "first_episode_published_at", "latest_episode_published_at", "updated_at"
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        "a-3", "Solo Leveling", "Ore dake Level Up", "Solo Leveling", null,
        "https://img/solo.jpg", null, "Caçador mais fraco sobe de nível.",
        "TV", "AIRING", 12, 2025, "WINTER", JSON.stringify(["Action"]), 84, 300, 95,
        0, null, "JP", null,
        0, null, null, "2025-01-15T12:00:00.000Z",
      ],
    },
    {
      sql: `INSERT INTO "public_anime_projection" (
        "anime_id", "title", "format", "status", "year", "season", "genres",
        "popularity", "hidden", "archived_at", "country_of_origin", "published_episode_count", "updated_at"
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: ["a-hidden", "Hidden Anime", "TV", "AIRING", 2025, "WINTER", "[]", 9999, 1, null, "JP", 0, "2025-01-18T00:00:00.000Z"],
    },
    {
      sql: `INSERT INTO "public_anime_projection" (
        "anime_id", "title", "format", "status", "year", "season", "genres",
        "popularity", "hidden", "archived_at", "country_of_origin", "published_episode_count", "updated_at"
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: ["a-archived", "Archived Anime", "TV", "FINISHED", 2024, "FALL", "[]", 9998, 0, "2025-01-01T00:00:00.000Z", "JP", 0, "2025-01-18T00:00:00.000Z"],
    },
    {
      sql: `INSERT INTO "public_anime_projection" (
        "anime_id", "title", "format", "status", "year", "season", "genres",
        "popularity", "hidden", "archived_at", "country_of_origin", "published_episode_count", "updated_at"
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: ["a-cn", "Donghua CN", "TV", "AIRING", 2025, "WINTER", "[]", 9997, 0, null, "CN", 1, "2025-01-18T00:00:00.000Z"],
    },
    // Episodes:
    {
      sql: `INSERT INTO "public_episode_projection" (
        "episode_id", "anime_id", "season_number", "episode_number", "title",
        "audio", "published", "published_at", "badge_lancamento", "badge_novo", "badge_final",
        "source_count", "has_playable_source", "updated_at"
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: ["ep-1", "a-1", 1, 1, "O Fim da Jornada", "sub", 1, "2025-01-10T10:00:00.000Z", 1, 0, 0, 2, 1, "2025-01-10T10:00:00.000Z"],
    },
    {
      sql: `INSERT INTO "public_episode_projection" (
        "episode_id", "anime_id", "season_number", "episode_number", "title",
        "audio", "published", "published_at", "badge_lancamento", "badge_novo", "badge_final",
        "source_count", "has_playable_source", "updated_at"
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: ["ep-2", "a-1", 2, 1, "Nova Jornada Dublado", "dub", 1, "2025-01-17T10:00:00.000Z", 0, 1, 0, 1, 1, "2025-01-17T10:00:00.000Z"],
    },
    {
      sql: `INSERT INTO "public_episode_projection" (
        "episode_id", "anime_id", "season_number", "episode_number", "title",
        "audio", "published", "published_at", "badge_lancamento", "badge_novo", "badge_final",
        "source_count", "has_playable_source", "updated_at"
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: ["ep-3", "a-2", 1, 1, "Filme Completo", "sub", 1, "2025-01-12T10:00:00.000Z", 0, 0, 1, 0, 0, "2025-01-12T10:00:00.000Z"],
    },
    {
      sql: `INSERT INTO "public_episode_projection" (
        "episode_id", "anime_id", "season_number", "episode_number", "title",
        "audio", "published", "published_at", "badge_lancamento", "badge_novo", "badge_final",
        "source_count", "has_playable_source", "updated_at"
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: ["ep-draft", "a-1", 2, 2, "Rascunho Não Publicado", "sub", 0, null, 0, 0, 0, 0, 0, "2025-01-18T10:00:00.000Z"],
    },
    {
      sql: `INSERT INTO "public_episode_projection" (
        "episode_id", "anime_id", "season_number", "episode_number", "title",
        "audio", "published", "published_at", "badge_lancamento", "badge_novo", "badge_final",
        "source_count", "has_playable_source", "updated_at"
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: ["ep-cn", "a-cn", 1, 1, "CN Ep", "sub", 1, "2025-01-18T10:00:00.000Z", 0, 0, 0, 1, 1, "2025-01-18T10:00:00.000Z"],
    },
    // Aliases (multi-hop chain: old-frieren-0 -> old-frieren-1 -> a-1):
    {
      sql: `INSERT INTO "public_anime_alias_projection" (
        "old_id", "current_id", "anilist_id", "mal_id", "kitsu_id", "title_norm", "format", "year", "is_dubbed"
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: ["old-frieren-1", "a-1", 154587, 52991, 46474, "frieren beyond journey", "TV", 2025, 0],
    },
    {
      sql: `INSERT INTO "public_anime_alias_projection" (
        "old_id", "current_id", "anilist_id", "mal_id", "kitsu_id", "title_norm", "format", "year", "is_dubbed"
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: ["old-frieren-0", "old-frieren-1", null, null, null, "elfa maga antiga", "TV", 2025, 0],
    },
    {
      sql: `INSERT INTO "public_anime_alias_projection" (
        "old_id", "current_id", "anilist_id", "mal_id", "kitsu_id", "title_norm", "format", "year", "is_dubbed"
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: ["old-yourname", "a-2", 21519, 32281, 11614, "seu nome", "MOVIE", 2024, 0],
    },
  ]);

  return db;
}

async function createLegacyCatalogDb(): Promise<Client> {
  const db = createClient({ url: ":memory:" });
  await db.batch([
    `CREATE TABLE "_turso_migrations" ("version" INTEGER PRIMARY KEY, "name" TEXT NOT NULL, "applied_at" TEXT)`,
    `INSERT INTO "_turso_migrations" ("version", "name") VALUES (1, '0001_core'), (2, '0002_idx'), (3, '0003_extra_idx'), (4, '0004_fts5'), (5, '0005_repair'), (6, '0006_legacy')`,
    `CREATE TABLE "catalog_anime" (
      "id" TEXT PRIMARY KEY, "title" TEXT NOT NULL, "anilistId" INTEGER, "malId" INTEGER, "kitsuId" INTEGER,
      "titleRomaji" TEXT, "titleEnglish" TEXT, "titleNative" TEXT, "cover" TEXT, "banner" TEXT, "synopsis" TEXT,
      "format" TEXT, "status" TEXT, "episodesCount" INTEGER, "year" INTEGER, "season" TEXT, "genres" TEXT DEFAULT '[]',
      "trailerId" TEXT, "title_norm" TEXT, "search_blob" TEXT, "hidden" INTEGER DEFAULT 0, "show_in_recent" INTEGER DEFAULT 1,
      "score" INTEGER, "popularity" INTEGER, "trending" INTEGER, "archived_at" TEXT, "episode_history" TEXT DEFAULT '[]',
      "country_of_origin" TEXT, "duplicate_of_id" TEXT, "createdAt" TEXT, "updatedAt" TEXT
    )`,
    `CREATE TABLE "catalog_anime_id_alias" (
      "old_id" TEXT PRIMARY KEY, "current_id" TEXT, "anilist_id" INTEGER, "mal_id" INTEGER, "kitsu_id" INTEGER,
      "title_norm" TEXT, "format" TEXT, "year" INTEGER, "is_dubbed" INTEGER DEFAULT 0,
      "episode_history" TEXT DEFAULT '[]', "archived_at" TEXT, "created_at" TEXT, "updated_at" TEXT
    )`,
    `CREATE TABLE "anime_alias" ("anime_id" TEXT, "alias" TEXT, "alias_norm" TEXT)`,
    `CREATE TABLE "catalog_season" ("animeId" TEXT, "number" INTEGER, "title" TEXT, "position" INTEGER, "createdAt" TEXT)`,
    `CREATE TABLE "catalog_episode" (
      "id" TEXT PRIMARY KEY, "animeId" TEXT, "seasonNumber" INTEGER, "number" INTEGER, "title" TEXT,
      "thumbnail" TEXT, "duration" TEXT, "synopsis" TEXT, "videoUrl" TEXT, "videoUrl2" TEXT,
      "videoUrl3" TEXT, "videoUrl4" TEXT, "videoUrl5" TEXT, "hikari_player_episode_id" TEXT,
      "audio" TEXT, "opening_start_seconds" INTEGER, "opening_end_seconds" INTEGER,
      "published" INTEGER, "publishedAt" TEXT, "createdAt" TEXT, "updatedAt" TEXT,
      "badge_lancamento" INTEGER DEFAULT 0, "badge_novo" INTEGER DEFAULT 0, "badge_final" INTEGER DEFAULT 0
    )`,
    `CREATE TABLE "episode_sources" ("id" TEXT PRIMARY KEY, "episode_id" TEXT, "lang" TEXT, "status" TEXT, "provider" TEXT, "priority" INTEGER, "direct_url" TEXT, "url_path" TEXT)`,
    `CREATE TABLE "turso_sync_state" ("entity" TEXT PRIMARY KEY)`,
    `CREATE INDEX "catalog_anime_anilist_idx" ON "catalog_anime" ("anilistId")`,
    `CREATE INDEX "catalog_anime_mal_idx" ON "catalog_anime" ("malId")`,
    `CREATE INDEX "catalog_anime_kitsu_idx" ON "catalog_anime" ("kitsuId")`,
    `CREATE INDEX "catalog_anime_title_norm_idx" ON "catalog_anime" ("title_norm")`,
    `CREATE INDEX "idx_catalog_anime_hidden" ON "catalog_anime" ("hidden")`,
    `CREATE INDEX "catalog_anime_active_idx" ON "catalog_anime" ("archived_at")`,
    `CREATE INDEX "idx_catalog_anime_popularity" ON "catalog_anime" ("popularity" DESC)`,
    `CREATE INDEX "idx_catalog_anime_trending" ON "catalog_anime" ("trending" DESC)`,
    `CREATE INDEX "idx_catalog_anime_score" ON "catalog_anime" ("score" DESC)`,
    `CREATE INDEX "idx_catalog_anime_season_year" ON "catalog_anime" ("season", "year")`,
    `CREATE INDEX "catalog_anime_year_upper_season_active_idx" ON "catalog_anime" ("year", UPPER(TRIM("season")))`,
    `CREATE INDEX "catalog_anime_country_of_origin_idx" ON "catalog_anime" ("country_of_origin")`,
    `CREATE INDEX "catalog_anime_duplicate_of_id_idx" ON "catalog_anime" ("duplicate_of_id")`,
    `CREATE INDEX "catalog_anime_updated_id_idx" ON "catalog_anime" ("updatedAt", "id")`,
    `CREATE INDEX "catalog_season_anime_position_idx" ON "catalog_season" ("animeId", "position")`,
    `CREATE INDEX "catalog_episode_animeId_idx" ON "catalog_episode" ("animeId")`,
    `CREATE INDEX "catalog_episode_published_recent_idx" ON "catalog_episode" ("published", "publishedAt" DESC)`,
    `CREATE INDEX "catalog_episode_pub_anime_order_idx" ON "catalog_episode" ("animeId", "seasonNumber", "number")`,
    `CREATE INDEX "catalog_episode_pub_jday_anime_idx" ON "catalog_episode" ("published", "animeId")`,
    `CREATE INDEX "catalog_episode_updated_id_idx" ON "catalog_episode" ("updatedAt", "id")`,
    `CREATE INDEX "episode_sources_ep" ON "episode_sources" ("episode_id")`,
    `CREATE INDEX "episode_sources_ep_lang_prio_idx" ON "episode_sources" ("episode_id", "lang", "priority")`,
    `CREATE INDEX "episode_sources_ep_lang_status_idx" ON "episode_sources" ("episode_id", "lang", "status")`,
    `CREATE UNIQUE INDEX "episode_sources_ep_prov_lang_url_uidx" ON "episode_sources" ("episode_id", "provider", "lang", "direct_url")`,
    `CREATE INDEX "idx_catalog_anime_id_alias_current_id" ON "catalog_anime_id_alias" ("current_id")`,
    `CREATE INDEX "idx_catalog_anime_id_alias_anilist_dub" ON "catalog_anime_id_alias" ("anilist_id", "is_dubbed")`,
    `CREATE INDEX "idx_catalog_anime_id_alias_mal_dub" ON "catalog_anime_id_alias" ("mal_id", "is_dubbed")`,
    `CREATE INDEX "idx_catalog_anime_id_alias_kitsu_dub" ON "catalog_anime_id_alias" ("kitsu_id", "is_dubbed")`,
    `CREATE INDEX "idx_catalog_anime_id_alias_identity_attr" ON "catalog_anime_id_alias" ("title_norm", "format", "year", "is_dubbed")`,
    `CREATE INDEX "anime_alias_norm_idx" ON "anime_alias" ("alias_norm")`,
    `INSERT INTO "catalog_anime" ("id", "title", "format", "status", "year", "season", "genres", "hidden", "popularity", "country_of_origin", "updatedAt")
     VALUES ('legacy-1', 'Anime Legado', 'TV', 'FINISHED', 2023, 'SPRING', '["Sci-Fi"]', 0, 100, 'JP', '2023-05-01T00:00:00.000Z')`,
  ]);
  return db;
}

test("Correção 2 (1): flag desabilitada preserva leitura legada sem tocar em hikari-public-read", async () => {
  resetTursoCatalogReadinessCacheForTests();
  assert.equal(isTursoPublicReadSplitEnabled({}), false);
  assert.equal(isTursoPublicReadSplitEnabled({ TURSO_SPLIT_MODE: "legacy" }), false);

  const legacyDb = await createLegacyCatalogDb();
  const list = await listTursoPublicCatalogAnimes(
    { page: 1, pageSize: 10 },
    {
      clientOverride: legacyDb,
      envOverride: {
        TURSO_SPLIT_MODE: "legacy",
        HIKARI_TURSO_SEARCH_MODE: "legacy",
      },
      bypassCache: true,
    },
  );
  assert.equal(list.totalCount, 1);
  assert.equal(list.items[0]?.id, "legacy-1");
  assert.equal(list.items[0]?.titles.romaji, "Anime Legado");
  legacyDb.close();
});

test("Correção 2 (2): flag habilitada lê animes via public_anime_projection sem tocar em bancos proprietários", async () => {
  resetTursoCatalogReadinessCacheForTests();
  const rawDb = await createSeededPublicReadDb();
  const recordedSqls: string[] = [];
  const pubDb = wrapReadOnlyAuditClient(rawDb, recordedSqls);

  const opts = {
    publicReadClientOverride: pubDb,
    catalogClientOverride: createExplodingClient("hikari-catalog"),
    episodesClientOverride: createExplodingClient("hikari-episodes"),
    envOverride: { TURSO_SPLIT_MODE: "split" },
    bypassCache: true,
  };

  // Listagem completa visível ordenada por popularity DESC (a-2: 900, a-1: 500, a-3: 300)
  const list = await listTursoPublicCatalogAnimes({ page: 1, pageSize: 10 }, opts);
  assert.deepEqual(
    list.items.map((a) => a.id),
    ["a-2", "a-1", "a-3"],
  );
  assert.equal(list.totalCount, 3);
  assert.equal(list.items.find((a) => a.id === "a-1")?.hasEpisode, true);
  assert.equal(list.items.find((a) => a.id === "a-1")?.isDubbed, true);
  assert.equal(list.items.find((a) => a.id === "a-3")?.hasEpisode, false);

  // Detalhe por ID + índice + opções de filtro
  const detail = await buildTursoLocalAnimeById("a-1", opts);
  assert.ok(detail);
  assert.equal(detail.id, "a-1");
  assert.equal(detail.hasEpisode, true);
  assert.equal(detail.isDubbed, true);
  assert.equal(detail.seasons.length, 2);

  const indexRows = await loadTursoCatalogIndexRows(opts);
  assert.ok(indexRows.some((r) => r.id === "a-1" && r.hasEpisode && r.hasDubbedEpisode));
  assert.ok(!indexRows.some((r) => r.id === "a-archived"));

  const animeOptions = await getTursoPublicCatalogAnimeOptions(opts);
  // Somente animes com episódio publicado E has_playable_source = 1 (a-1; a-2 não é playable, a-cn é CN)
  assert.deepEqual(
    animeOptions.map((o) => o.id),
    ["a-1"],
  );

  // Confirma que todas as queries em hikari-public-read foram SELECT somente leitura
  assert.ok(recordedSqls.some((s) => s.includes('"public_anime_projection"')));
  assert.ok(recordedSqls.every((s) => /^SELECT\b/i.test(s)));
  rawDb.close();
});

test("Correção 2 (3): flag habilitada lê episódios e temporadas via public_episode_projection", async () => {
  resetTursoCatalogReadinessCacheForTests();
  const rawDb = await createSeededPublicReadDb();
  const recordedSqls: string[] = [];
  const pubDb = wrapReadOnlyAuditClient(rawDb, recordedSqls);

  const opts = {
    publicReadClientOverride: pubDb,
    catalogClientOverride: createExplodingClient("hikari-catalog"),
    episodesClientOverride: createExplodingClient("hikari-episodes"),
    envOverride: { TURSO_PUBLIC_READ_SPLIT_ENABLED: "true" },
    bypassCache: true,
  };

  const seasons = await getTursoAnimeSeasons("a-1", opts);
  assert.deepEqual(
    seasons.map((s) => s.number),
    [1, 2],
  );

  const published = await getTursoPublishedEpisodes("a-1", opts);
  assert.deepEqual(
    published.episodes.map((e) => e.id),
    ["ep-1", "ep-2"],
  );
  assert.equal(published.episodes.some((e) => e.id === "ep-draft"), false);
  // Campos proibidos / ausentes na projeção permanecem nulos (incl. Hikari Player e videoUrl*)
  for (const ep of published.episodes) {
    assert.equal(ep.hikariPlayerEpisodeId, null);
    assert.equal(ep.videoUrl, null);
    assert.equal(ep.videoUrl2, null);
    assert.equal(ep.videoUrl3, null);
    assert.equal(ep.videoUrl4, null);
    assert.equal(ep.videoUrl5, null);
  }

  const globalEps = await getTursoPublicCatalogEpisodes({ limit: 10, offset: 0 }, opts);
  assert.equal(globalEps.status, "success");
  // Ordenado por published_at DESC (ep-2: 17, ep-3: 12, ep-1: 10); ep-cn e ep-draft excluídos
  assert.deepEqual(
    globalEps.episodes.map((e) => e.id),
    ["ep-2", "ep-3", "ep-1"],
  );

  assert.ok(recordedSqls.some((s) => s.includes('"public_episode_projection"')));
  assert.ok(recordedSqls.every((s) => /^SELECT\b/i.test(s)));
  rawDb.close();
});

test("Correção 2 (4): aliases resolvidos via public_anime_alias_projection (multi-hop, externo, visibilidade e busca)", async () => {
  resetTursoCatalogReadinessCacheForTests();
  const rawDb = await createSeededPublicReadDb();
  const recordedSqls: string[] = [];
  const pubDb = wrapReadOnlyAuditClient(rawDb, recordedSqls);

  const opts = {
    publicReadClientOverride: pubDb,
    catalogClientOverride: createExplodingClient("hikari-catalog"),
    episodesClientOverride: createExplodingClient("hikari-episodes"),
    envOverride: { TURSO_PUBLIC_READ_SPLIT_ENABLED: "true" },
    bypassCache: true,
  };

  // Multi-hop: old-frieren-0 -> old-frieren-1 -> a-1
  const resolved = await resolveTursoAnimeCandidateIds("old-frieren-0", opts);
  assert.equal(resolved.canonicalId, "a-1");
  assert.equal(resolved.resolvedFromAliasId, "old-frieren-0");
  assert.ok(resolved.candidateIds.includes("old-frieren-1"));
  assert.ok(resolved.candidateIds.includes("a-1"));

  // Reverso a partir do ID canônico
  const reverse = await resolveTursoAnimeCandidateIds("a-1", opts);
  assert.ok(reverse.candidateIds.includes("old-frieren-1"));
  assert.ok(reverse.candidateIds.includes("old-frieren-0"));

  // Busca por ID externo via public_anime_alias_projection
  const byAniList = await getTursoCatalogAnimeByExternalId({ anilistId: 154587 }, opts);
  assert.equal(byAniList?.id, "a-1");
  const byMal = await getTursoCatalogAnimeByExternalId({ malId: 32281 }, opts);
  assert.equal(byMal?.id, "a-2");

  // Visibilidade lida exclusivamente de public_anime_projection + public_anime_alias_projection
  const visRows = await queryTursoPublicVisibilityRows(opts);
  assert.ok(visRows.catalogRows.some((r) => r.id === "a-cn" && r.countryOfOrigin === "CN"));
  assert.ok(visRows.aliasRows.some((r) => r.oldId === "old-frieren-1" && r.anilistId === 154587));

  // Busca textual por alias
  const searchRes = await searchTursoCatalogAnimes("elfa maga", 10, opts);
  assert.deepEqual(
    searchRes.map((a) => a.id),
    ["a-1"],
  );

  // Busca paginada de episódios por alias
  const epByAlias = await getTursoPaginatedPublicEpisodes({ q: "elfa maga", page: 1, pageSize: 10 }, opts);
  assert.equal(epByAlias.status, "success");
  assert.deepEqual(
    epByAlias.episodes.map((e) => e.id),
    ["ep-2", "ep-1"],
  );

  assert.ok(recordedSqls.some((s) => s.includes('"public_anime_alias_projection"')));
  assert.ok(recordedSqls.every((s) => /^SELECT\b/i.test(s)));
  rawDb.close();
});

test("Correção 2 (5): paginação, filtros e ordenação preservados na leitura pública", async () => {
  resetTursoCatalogReadinessCacheForTests();
  const rawDb = await createSeededPublicReadDb();
  const recordedSqls: string[] = [];
  const pubDb = wrapReadOnlyAuditClient(rawDb, recordedSqls);

  const opts = {
    publicReadClientOverride: pubDb,
    envOverride: { TURSO_PUBLIC_READ_SPLIT_ENABLED: "true" },
    bypassCache: true,
  };

  // Filtros combinados + onlyWithEpisodes
  const filtered = await listTursoPublicCatalogAnimes(
    {
      format: "tv",
      status: "airing",
      season: "winter",
      year: 2025,
      genre: "fantasy",
      onlyWithEpisodes: true,
    },
    opts,
  );
  assert.equal(filtered.totalCount, 1);
  assert.deepEqual(
    filtered.items.map((a) => a.id),
    ["a-1"],
  );

  // Paginação determinística
  const page1 = await listTursoPublicCatalogAnimes({ page: 1, pageSize: 2 }, opts);
  const page2 = await listTursoPublicCatalogAnimes({ page: 2, pageSize: 2 }, opts);
  assert.equal(page1.totalCount, 3);
  assert.equal(page1.totalPages, 2);
  assert.deepEqual(page1.items.map((a) => a.id), ["a-2", "a-1"]);
  assert.deepEqual(page2.items.map((a) => a.id), ["a-3"]);

  // Paginação de episódios reproduzíveis (ep-3 não tem has_playable_source=1)
  const epPage1 = await getTursoPaginatedPublicEpisodes({ page: 1, pageSize: 1 }, opts);
  const epPage2 = await getTursoPaginatedPublicEpisodes({ page: 2, pageSize: 1 }, opts);
  assert.equal(epPage1.totalCount, 2);
  assert.equal(epPage1.totalPages, 2);
  assert.deepEqual(epPage1.episodes.map((e) => e.id), ["ep-2"]);
  assert.deepEqual(epPage2.episodes.map((e) => e.id), ["ep-1"]);

  // Filtro por animeId em episódios paginados
  const epFiltered = await getTursoPaginatedPublicEpisodes({ animeId: "a-2", page: 1, pageSize: 10 }, opts);
  assert.equal(epFiltered.status, "empty");
  assert.equal(epFiltered.totalCount, 0);

  rawDb.close();
});

test("Correção 2 (6): banco de projeção indisponível lança erro explícito sem fallback silencioso", async () => {
  resetTursoCatalogReadinessCacheForTests();
  const explodingCatalog = createExplodingClient("hikari-catalog");
  const explodingEpisodes = createExplodingClient("hikari-episodes");

  // Caso A: publicReadClientOverride: null
  await assert.rejects(
    () =>
      listTursoPublicCatalogAnimes(
        { page: 1, pageSize: 5 },
        {
          publicReadClientOverride: null,
          catalogClientOverride: explodingCatalog,
          episodesClientOverride: explodingEpisodes,
          envOverride: { TURSO_SPLIT_MODE: "split" },
          bypassCache: true,
        },
      ),
    (err: unknown) => err instanceof TursoError && err.statusCode === 503,
  );

  // Caso B: falha de rede / conexão no cliente de projeção
  await assert.rejects(
    () =>
      getTursoPublishedEpisodes("a-1", {
        publicReadClientOverride: createExplodingClient("hikari-public-read"),
        catalogClientOverride: explodingCatalog,
        episodesClientOverride: explodingEpisodes,
        envOverride: { TURSO_PUBLIC_READ_SPLIT_ENABLED: "true" },
        bypassCache: true,
      }),
    (err: unknown) => err instanceof TursoError,
  );

  // Caso C: schema incompleto (banco vazio)
  const emptyDb = createClient({ url: ":memory:" });
  await assert.rejects(
    () =>
      searchTursoCatalogAnimes("frieren", 5, {
        publicReadClientOverride: emptyDb,
        catalogClientOverride: explodingCatalog,
        episodesClientOverride: explodingEpisodes,
        envOverride: { TURSO_SPLIT_MODE: "split" },
        bypassCache: true,
      }),
    (err: unknown) => err instanceof TursoError && err.statusCode === 503,
  );
  emptyDb.close();
});

test("Correção 2 (7 e 8): colunas proibidas (incl. Hikari Player e URLs de vídeo) ausentes nas projeções e leitura estritamente read-only", async () => {
  const rawDb = await createSeededPublicReadDb();
  const tables = [
    "public_anime_projection",
    "public_episode_projection",
    "public_anime_alias_projection",
  ];
  for (const table of tables) {
    const info = await rawDb.execute(`PRAGMA table_info("${table}")`);
    const cols = new Set(info.rows.map((r) => String((r as Record<string, unknown>).name)));
    for (const forbidden of PUBLIC_READ_FORBIDDEN_COLUMNS) {
      assert.equal(
        cols.has(forbidden),
        false,
        `Coluna proibida ${forbidden} não deve existir em ${table}`,
      );
    }
  }
  rawDb.close();
});

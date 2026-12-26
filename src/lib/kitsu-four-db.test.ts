import assert from "node:assert/strict";
import test from "node:test";
import { createClient, type Client } from "@libsql/client/node";
import { KitsuApiClient } from "@/lib/kitsu-import/kitsu-client.server";
import {
  DryRunMutationBlockedError,
  assertMutationAllowed,
  runKitsuFourDbImport,
} from "@/lib/kitsu-import/importer.server";
import { mapKitsuAnimeBundle } from "@/lib/kitsu-import/mapper";
import { replaceFourDbContent } from "@/lib/kitsu-import/replace-content.server";
import { validateFourDbConsistency } from "@/lib/kitsu-import/consistency.server";
import type { KitsuImportCheckpoint, KitsuResource } from "@/lib/kitsu-import/types";
import { ensureTursoEntitiesSchema } from "@/lib/turso-entities-schema.server";
import {
  getAnimeCreditsFromEntitiesDb,
  getCompanyWorksFromEntitiesDb,
  getPersonWorksFromEntitiesDb,
  getStudioWorksFromEntitiesDb,
} from "@/lib/turso-entities-read.server";
import {
  getPublicAnimeProjectionById,
  getPublicEpisodeProjectionsByAnime,
  planPublicReadReconcile,
  reconcilePublicReadProjections,
  resolvePublicAnimeAliasProjection,
} from "@/lib/turso-public-read.server";
import {
  TURSO_EXPECTED_FTS5_TABLE_SQL,
  TURSO_EXPECTED_TRIGGER_SQL_DEFINITIONS,
  resetTursoCatalogReadinessCacheForTests,
} from "@/lib/turso-catalog-config";
import { TURSO_CATALOG_PRIMARY_MIGRATIONS } from "@/lib/turso-schema.server";

async function createHikariCatalogDb(): Promise<Client> {
  const db = createClient({ url: ":memory:" });
  await db.execute(`CREATE TABLE "_turso_migrations" (
    "version" INTEGER NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "applied_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  )`);
  for (const m of TURSO_CATALOG_PRIMARY_MIGRATIONS) {
    for (const stmt of m.statements) {
      await db.execute(stmt);
    }
    await db.execute({
      sql: 'INSERT INTO "_turso_migrations" ("version", "name") VALUES (?, ?)',
      args: [m.version, m.name],
    });
  }
  return db;
}

async function createHikariEntitiesDb(): Promise<Client> {
  const db = createClient({ url: ":memory:" });
  await ensureTursoEntitiesSchema({ clientOverride: db });
  return db;
}

async function createHikariEpisodesDb(): Promise<Client> {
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

async function createHikariPublicReadDb(): Promise<Client> {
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

function createMockKitsuFetch(options?: { failFirstWith429?: boolean }) {
  let triggered429 = false;
  const requests: string[] = [];

  const mockFetch = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    requests.push(url);

    if (options?.failFirstWith429 && !triggered429) {
      triggered429 = true;
      return new Response("Too Many Requests", {
        status: 429,
        headers: { "Retry-After": "0" },
      });
    }

    const parsed = new URL(url);
    const path = parsed.pathname;
    const offset = Number(parsed.searchParams.get("page[offset]") ?? "0");

    if (path === "/api/edge/anime") {
      if (offset === 0) {
        return Response.json({
          data: [
            {
              id: "1",
              type: "anime",
              attributes: {
                canonicalTitle: "Cowboy Bebop",
                titles: { en: "Cowboy Bebop", en_jp: "Cowboy Bebop", ja_jp: "カウボーイビバップ" },
                abbreviatedTitles: ["CB"],
                synopsis: "<p>Caçadores de recompensas no espaço.</p>",
                subtype: "TV",
                status: "finished",
                episodeCount: 2,
                startDate: "1998-04-03",
                averageRating: "86.5",
                userCount: 150000,
                youtubeVideoId: "abc123",
                posterImage: { large: "https://media.kitsu.app/anime/poster_images/1/large.jpg" },
                coverImage: { large: "https://media.kitsu.app/anime/cover_images/1/large.jpg" },
              },
              relationships: {
                categories: { data: [{ id: "10", type: "categories" }] },
                genres: { data: [{ id: "20", type: "genres" }] },
                mappings: {
                  data: [
                    { id: "m1", type: "mappings" },
                    { id: "m2", type: "mappings" },
                  ],
                },
              },
            },
          ],
          included: [
            { id: "10", type: "categories", attributes: { title: "Space" } },
            { id: "20", type: "genres", attributes: { name: "Sci-Fi" } },
            { id: "m1", type: "mappings", attributes: { externalSite: "myanimelist/anime", externalId: "1" } },
            { id: "m2", type: "mappings", attributes: { externalSite: "anilist/anime", externalId: "1" } },
          ],
          links: {
            next: "https://kitsu.io/api/edge/anime?sort=id&page[limit]=20&page[offset]=20&include=categories,genres,mappings",
          },
        });
      }
      return Response.json({
        data: [
          {
            id: "2",
            type: "anime",
            attributes: {
              canonicalTitle: "Trigun",
              titles: { en_jp: "Trigun" },
              synopsis: null,
              subtype: "TV",
              status: "finished",
              episodeCount: 1,
              startDate: null,
              averageRating: "81.2",
              userCount: 90000,
            },
            relationships: {
              categories: { data: [] },
              genres: { data: [] },
              mappings: { data: [] },
            },
          },
        ],
        included: [],
        links: { next: null },
      });
    }

    if (path === "/api/edge/anime/1/characters") {
      return Response.json({
        data: [
          {
            id: "mc1",
            type: "animeCharacters",
            attributes: { role: "main" },
            relationships: {
              character: { data: { id: "101", type: "characters" } },
              voices: { data: [{ id: "v1", type: "castings" }] },
            },
          },
        ],
        included: [
          {
            id: "101",
            type: "characters",
            attributes: {
              canonicalName: "Spike Spiegel",
              names: { ja_jp: "スパイク・スピーゲル" },
              image: { large: "https://media.kitsu.app/characters/images/101/large.jpg" },
            },
          },
          {
            id: "v1",
            type: "castings",
            attributes: { locale: "ja_jp" },
            relationships: { person: { data: { id: "201", type: "people" } } },
          },
          {
            id: "201",
            type: "people",
            attributes: {
              name: "Koichi Yamadera",
              image: { large: "https://media.kitsu.app/people/images/201/large.jpg" },
            },
          },
        ],
        links: { next: null },
      });
    }

    if (path === "/api/edge/anime/1/staff") {
      return Response.json({
        data: [
          {
            id: "st1",
            type: "animeStaff",
            attributes: { role: "Director" },
            relationships: { person: { data: { id: "202", type: "people" } } },
          },
        ],
        included: [
          {
            id: "202",
            type: "people",
            attributes: { name: "Shinichiro Watanabe" },
          },
        ],
        links: { next: null },
      });
    }

    if (path === "/api/edge/anime/1/productions") {
      return Response.json({
        data: [
          {
            id: "pr1",
            type: "animeProductions",
            attributes: { role: "studio" },
            relationships: { company: { data: { id: "301", type: "producers" } } },
          },
          {
            id: "pr2",
            type: "animeProductions",
            attributes: { role: "producer" },
            relationships: { company: { data: { id: "302", type: "producers" } } },
          },
          {
            id: "pr3",
            type: "animeProductions",
            attributes: { role: "sound" },
            relationships: { company: { data: { id: "303", type: "producers" } } },
          },
        ],
        included: [
          { id: "301", type: "producers", attributes: { name: "Sunrise" } },
          { id: "302", type: "producers", attributes: { name: "Bandai Visual" } },
          { id: "303", type: "producers", attributes: { name: "Victor Entertainment" } },
        ],
        links: { next: null },
      });
    }

    if (path === "/api/edge/anime/1/episodes") {
      if (offset === 0) {
        return Response.json({
          data: [
            {
              id: "e1",
              type: "episodes",
              attributes: {
                number: 1,
                canonicalTitle: "Asteroid Blues",
                synopsis: "Primeiro episódio.",
                length: 24,
                airdate: "1998-04-03",
              },
            },
          ],
          links: {
            next: "https://kitsu.io/api/edge/anime/1/episodes?sort=number&page[limit]=20&page[offset]=20",
          },
        });
      }
      return Response.json({
        data: [
          {
            id: "e2",
            type: "episodes",
            attributes: {
              number: 2,
              canonicalTitle: "Stray Dog Strut",
              synopsis: null,
              length: 24,
              airdate: null,
            },
          },
        ],
        links: { next: null },
      });
    }

    if (path.startsWith("/api/edge/anime/2/")) {
      return Response.json({ data: [], included: [], links: { next: null } });
    }

    return new Response("Not found", { status: 404 });
  }) as typeof fetch;

  return { mockFetch, requests };
}

test("Kitsu mapper maps full JSON:API graph, reports missing fields, and never invents streaming URLs", () => {
  const bundle = mapKitsuAnimeBundle({
    anime: {
      id: "1",
      type: "anime",
      attributes: {
        canonicalTitle: "Cowboy Bebop",
        titles: { en_jp: "Cowboy Bebop", ja_jp: "カウボーイビバップ" },
        subtype: "tv",
        status: "finished",
        startDate: "1998-04-03",
        averageRating: "86.5",
        userCount: 1000,
      },
      relationships: {
        categories: { data: [{ id: "10", type: "categories" }] },
        mappings: { data: [{ id: "m1", type: "mappings" }] },
      },
    },
    animeIncluded: [
      { id: "10", type: "categories", attributes: { title: "Action" } },
      { id: "m1", type: "mappings", attributes: { externalSite: "myanimelist/anime", externalId: "1" } },
    ],
    productionsData: [
      {
        id: "p1",
        type: "animeProductions",
        attributes: { role: "studio" },
        relationships: { company: { data: { id: "301", type: "producers" } } },
      },
      {
        id: "p2",
        type: "animeProductions",
        attributes: { role: "sound" },
        relationships: { company: { data: { id: "303", type: "producers" } } },
      },
    ] as KitsuResource[],
    productionsIncluded: [
      { id: "301", type: "producers", attributes: { name: "Sunrise" } },
      { id: "303", type: "producers", attributes: { name: "Victor" } },
    ],
    episodesData: [
      { id: "e1", type: "episodes", attributes: { number: 1, canonicalTitle: "Ep 1", airdate: null, length: 24 } },
    ],
  });

  assert.equal(bundle.anime.id, "kitsu-1");
  assert.equal(bundle.anime.malId, 1);
  assert.equal(bundle.anime.anilistId, null);
  assert.equal(bundle.anime.season, "SPRING");
  assert.equal(bundle.anime.year, 1998);
  assert.equal(bundle.anime.country_of_origin, null);
  assert.deepEqual(bundle.anime.genres, ["Action"]);
  assert.equal(bundle.studios.length, 1);
  assert.deepEqual(bundle.coverage.unmappedProductionRoles, ["sound"]);
  assert.equal(bundle.coverage.missingEpisodeAirdates, 1);
  assert.equal(bundle.episodes[0]?.id, "kitsu-ep-1-1");
  assert.equal("videoUrl" in bundle.episodes[0]!, false);
});

test("KitsuApiClient paginates links.next, retries 429, and detects pagination cycles", async () => {
  const { mockFetch, requests } = createMockKitsuFetch({ failFirstWith429: true });
  const client = new KitsuApiClient({
    fetchImpl: mockFetch,
    minDelayMs: 0,
    baseBackoffMs: 1,
    sleepImpl: async () => {},
  });

  const episodes = await client.fetchAnimeEpisodes(1);
  assert.equal(episodes.pagesFetched, 2);
  assert.equal(episodes.episodes.length, 2);
  assert.ok(requests.length >= 3);

  const cyclicClient = new KitsuApiClient({
    fetchImpl: (async () =>
      Response.json({
        data: [],
        links: { next: "https://kitsu.io/api/edge/anime?page[offset]=0" },
      })) as typeof fetch,
    minDelayMs: 0,
  });
  await assert.rejects(
    () => cyclicClient.fetchAllPages("/anime?page[offset]=0"),
    /Ciclo detectado/,
  );
});

test("DRY-RUN blocks SQL mutations and leaves all 4 databases untouched", async () => {
  assert.throws(() => assertMutationAllowed(true, "INSERT INTO catalog_anime VALUES (1)"), DryRunMutationBlockedError);
  assert.throws(() => assertMutationAllowed(true, "UPDATE catalog_anime SET title='x'"), DryRunMutationBlockedError);
  assert.throws(() => assertMutationAllowed(true, "DELETE FROM catalog_anime"), DryRunMutationBlockedError);
  assert.throws(() => assertMutationAllowed(true, "DROP TABLE catalog_anime"), DryRunMutationBlockedError);
  assert.throws(() => assertMutationAllowed(true, "ALTER TABLE catalog_anime ADD COLUMN x TEXT"), DryRunMutationBlockedError);

  const catalog = await createHikariCatalogDb();
  const entities = await createHikariEntitiesDb();
  const episodes = await createHikariEpisodesDb();
  const publicRead = await createHikariPublicReadDb();
  resetTursoCatalogReadinessCacheForTests();

  const { mockFetch } = createMockKitsuFetch();
  const kitsuClient = new KitsuApiClient({ fetchImpl: mockFetch, minDelayMs: 0 });

  const report = await runKitsuFourDbImport({
    kitsuClient,
    dbClients: { catalog, entities, episodes, publicRead },
    rebuildPublicRead: true,
  });

  assert.equal(report.mode, "DRY_RUN");
  assert.equal(report.mutationsExecuted, 0);
  assert.ok(report.mutationsAttempted > 0);
  assert.equal(report.animesProcessed, 2);
  assert.equal(report.coverage.externalImageUrlsObserved, 4);
  assert.equal(report.publicReadReconciled, false);
  assert.ok(report.publicReadPlanned !== null);

  const catCount = await catalog.execute('SELECT COUNT(*) AS c FROM "catalog_anime"');
  const entCount = await entities.execute('SELECT COUNT(*) AS c FROM "catalog_character"');
  const epCount = await episodes.execute('SELECT COUNT(*) AS c FROM "catalog_episode"');
  const pubCount = await publicRead.execute('SELECT COUNT(*) AS c FROM "public_anime_projection"');
  assert.equal(Number(catCount.rows[0]?.c), 0);
  assert.equal(Number(entCount.rows[0]?.c), 0);
  assert.equal(Number(epCount.rows[0]?.c), 0);
  assert.equal(Number(pubCount.rows[0]?.c), 0);

  await assert.rejects(
    () => runKitsuFourDbImport({ dryRun: false, confirm: false, kitsuClient, dbClients: { catalog, entities, episodes } }),
    /Importação real bloqueada/,
  );

  await Promise.all([catalog.close(), entities.close(), episodes.close(), publicRead.close()]);
});

test("Full 4-DB import, idempotency, checkpoint/resume, playback preservation, Public Read rebuild, and outage independence", async () => {
  const catalog = await createHikariCatalogDb();
  const entities = await createHikariEntitiesDb();
  const episodes = await createHikariEpisodesDb();
  const publicRead = await createHikariPublicReadDb();
  resetTursoCatalogReadinessCacheForTests();

  // Seed existing Hikari playback data to guarantee importer NEVER overwrites/deletes it
  await episodes.execute({
    sql: `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "videoUrl", "audio", "opening_start_seconds", "published")
          VALUES ('kitsu-ep-1-1', 'kitsu-1', 1, 1, 'Antigo', 'https://player.hikari.local/stream/ep1.m3u8', 'dub', 90, 1)`,
    args: [],
  });
  await episodes.execute({
    sql: `INSERT INTO "episode_sources" ("id", "episode_id", "provider", "lang", "url_path", "status")
          VALUES ('src-1', 'kitsu-ep-1-1', 'hikari', 'dub', '/stream/ep1.m3u8', 'active')`,
    args: [],
  });

  const { mockFetch } = createMockKitsuFetch();
  const kitsuClient = new KitsuApiClient({ fetchImpl: mockFetch, minDelayMs: 0 });
  const savedCheckpoints: KitsuImportCheckpoint[] = [];

  const firstRun = await runKitsuFourDbImport({
    dryRun: false,
    confirm: true,
    kitsuClient,
    dbClients: { catalog, entities, episodes, publicRead },
    rebuildPublicRead: true,
    onCheckpoint: (cp) => {
      savedCheckpoints.push(JSON.parse(JSON.stringify(cp)) as KitsuImportCheckpoint);
    },
  });

  assert.equal(firstRun.mode, "EXECUTE");
  assert.equal(firstRun.animesProcessed, 2);
  assert.equal(firstRun.publicReadReconciled, true);
  assert.ok(savedCheckpoints.length >= 2);
  assert.equal(savedCheckpoints.at(-1)?.completed, true);

  // Verify ZERO entity rows were written inside hikari-catalog
  const consistency = await validateFourDbConsistency({
    catalog,
    entities,
    episodes,
    publicRead,
  });
  assert.equal(consistency.ok, true, JSON.stringify(consistency, null, 2));
  assert.deepEqual(consistency.legacyEntityRowsInCatalog, {});
  assert.equal(consistency.counts.catalog.catalog_anime, 2);
  assert.equal(consistency.counts.catalog.catalog_anime_fts, 2);
  assert.equal(consistency.counts.entities.catalog_character, 1);
  assert.equal(consistency.counts.entities.catalog_person, 2);
  assert.equal(consistency.counts.entities.catalog_studio, 1);
  assert.equal(consistency.counts.entities.catalog_company, 1);
  assert.equal(consistency.counts.episodes.catalog_episode, 2);
  assert.equal(consistency.counts.episodes.episode_sources, 1);

  // Verify existing playback URL & source were preserved intact
  const epRow = await episodes.execute(
    `SELECT "title", "videoUrl", "audio", "opening_start_seconds" FROM "catalog_episode" WHERE "id" = 'kitsu-ep-1-1'`,
  );
  assert.equal(epRow.rows[0]?.title, "Asteroid Blues");
  assert.equal(epRow.rows[0]?.videoUrl, "https://player.hikari.local/stream/ep1.m3u8");
  assert.equal(epRow.rows[0]?.audio, "dub");
  assert.equal(Number(epRow.rows[0]?.opening_start_seconds), 90);

  // Verify idempotent re-run produces identical counts
  const secondRun = await runKitsuFourDbImport({
    dryRun: false,
    confirm: true,
    kitsuClient,
    dbClients: { catalog, entities, episodes, publicRead },
    rebuildPublicRead: true,
  });
  assert.equal(secondRun.animesProcessed, 2);
  const afterSecond = await validateFourDbConsistency({ catalog, entities, episodes, publicRead });
  assert.equal(afterSecond.counts.catalog.catalog_anime, 2);
  assert.equal(afterSecond.counts.entities.character_voice_actor, 1);
  assert.equal(afterSecond.counts.episodes.catalog_episode, 2);

  // Verify checkpoint resume skips already processed IDs
  const resumedRun = await runKitsuFourDbImport({
    dryRun: false,
    confirm: true,
    kitsuClient,
    dbClients: { catalog, entities, episodes, publicRead },
    initialCheckpoint: {
      version: 1,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nextPageUrl: null,
      pagesCompleted: 0,
      processedAnimeIds: ["kitsu-1"],
      completed: false,
    },
  });
  assert.equal(resumedRun.animesSkippedFromCheckpoint, 1);
  assert.equal(resumedRun.animesProcessed, 1);

  // Verify Public Read dry-run plan detects updatedAt drift from resumedRun (no rebuild)
  const prPlanBefore = await planPublicReadReconcile({
    catalogClientOverride: catalog,
    episodesClientOverride: episodes,
    publicReadClientOverride: publicRead,
    bypassReadinessCache: true,
  });
  assert.equal(prPlanBefore.mode, "DRY_RUN");
  assert.equal(prPlanBefore.animeInserts, 0);
  assert.equal(prPlanBefore.animeUpdates, 1);
  assert.equal(prPlanBefore.animeDeletes, 0);

  await reconcilePublicReadProjections({
    catalogClientOverride: catalog,
    episodesClientOverride: episodes,
    publicReadClientOverride: publicRead,
    bypassReadinessCache: true,
  });

  const prPlan = await planPublicReadReconcile({
    catalogClientOverride: catalog,
    episodesClientOverride: episodes,
    publicReadClientOverride: publicRead,
    bypassReadinessCache: true,
  });
  assert.equal(prPlan.mode, "DRY_RUN");
  assert.equal(prPlan.animeInserts, 0);
  assert.equal(prPlan.animeUpdates, 0);
  assert.equal(prPlan.animeDeletes, 0);

  // === EXTERNAL API INDEPENDENCE TEST (simulate total Kitsu/Tenrai/AniList/Jikan outage) ===
  const prevFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    throw new Error(`Chamada HTTP externa bloqueada no teste de independência: ${url}`);
  }) as typeof fetch;

  try {
    // 1. Search catalog via FTS5
    const ftsRes = await catalog.execute({
      sql: `SELECT a."id", a."title" FROM "catalog_anime_fts" f INNER JOIN "catalog_anime" a ON a."id" = f."anime_id" WHERE "catalog_anime_fts" MATCH ?`,
      args: ['"cowboy"'],
    });
    assert.equal(ftsRes.rows.length, 1);
    assert.equal(ftsRes.rows[0]?.id, "kitsu-1");

    // 2. Anime credits from hikari-entities + hikari-catalog
    const credits = await getAnimeCreditsFromEntitiesDb(
      { animeId: "kitsu-1" },
      { entitiesClientOverride: entities, catalogClientOverride: catalog },
    );
    assert.ok(credits);
    assert.deepEqual(credits.studios, ["Sunrise"]);
    assert.equal(credits.companies.length, 1);
    assert.equal(credits.companies[0]?.name, "Bandai Visual");
    assert.equal(credits.characters[0]?.name.full, "Spike Spiegel");
    assert.equal(credits.characters[0]?.voiceActors[0]?.name.full, "Koichi Yamadera");
    assert.equal(credits.staff[0]?.name, "Shinichiro Watanabe");

    // 3. Studio, Company, and Person works
    const studioWorks = await getStudioWorksFromEntitiesDb("Sunrise", null, {
      entitiesClientOverride: entities,
      catalogClientOverride: catalog,
    });
    assert.equal(studioWorks?.studioAnimes?.[0]?.id, "kitsu-1");

    const companyWorks = await getCompanyWorksFromEntitiesDb("Bandai Visual", null, {
      entitiesClientOverride: entities,
      catalogClientOverride: catalog,
    });
    assert.equal(companyWorks?.studioAnimes?.[0]?.id, "kitsu-1");

    const vaWorks = await getPersonWorksFromEntitiesDb("Koichi Yamadera", null, "dublador", {
      entitiesClientOverride: entities,
      catalogClientOverride: catalog,
    });
    assert.equal(vaWorks?.dubladorWorks?.[0]?.character.name, "Spike Spiegel");

    const staffWorks = await getPersonWorksFromEntitiesDb("Shinichiro Watanabe", null, "staff", {
      entitiesClientOverride: entities,
      catalogClientOverride: catalog,
    });
    assert.equal(staffWorks?.staffWorks?.[0]?.roleLabel, "Director");

    // 4. Episodes & Public Read projections
    const projAnime = await getPublicAnimeProjectionById("kitsu-1", {
      publicReadClientOverride: publicRead,
      bypassReadinessCache: true,
    });
    assert.equal(projAnime?.title, "Cowboy Bebop");
    assert.equal(projAnime?.publishedEpisodeCount, 2);

    const projEps = await getPublicEpisodeProjectionsByAnime("kitsu-1", {
      publicReadClientOverride: publicRead,
      bypassReadinessCache: true,
    });
    assert.equal(projEps.length, 2);

    const aliasResolved = await resolvePublicAnimeAliasProjection("1", {
      publicReadClientOverride: publicRead,
      bypassReadinessCache: true,
    });
    assert.equal(aliasResolved?.currentId, "kitsu-1");
  } finally {
    globalThis.fetch = prevFetch;
  }

  // Test duplicate detection if someone erroneously writes entity data into hikari-catalog
  await catalog.execute({
    sql: `INSERT INTO "catalog_studio" ("id", "name") VALUES ('legacy-s1', 'Legacy Studio')`,
    args: [],
  });
  const dupCheck = await validateFourDbConsistency({ catalog, entities, episodes, publicRead });
  assert.equal(dupCheck.ok, false);
  assert.equal(dupCheck.legacyEntityRowsInCatalog.catalog_studio, 1);

  // Test safe content replacement: DRY-RUN + guards + real execute preserving schema & episode_sources
  const replaceDry = await replaceFourDbContent({ catalog, entities, episodes, publicRead });
  assert.equal(replaceDry.mode, "DRY_RUN");
  assert.equal(replaceDry.totalRowsDeleted, 0);

  await assert.rejects(
    () => replaceFourDbContent({ catalog, entities, episodes, publicRead }, { dryRun: false, confirm: true, targetConfirm: "WRONG" }),
    /Limpeza real bloqueada/,
  );

  const replaceExec = await replaceFourDbContent(
    { catalog, entities, episodes, publicRead },
    {
      dryRun: false,
      confirm: true,
      targetConfirm: "FOUR_DBS",
      preservePlaybackSources: true,
      clearLegacyCatalogEntities: true,
    },
  );
  assert.equal(replaceExec.mode, "EXECUTE");
  assert.ok(replaceExec.totalRowsDeleted > 0);

  // Verify episode_sources preserved, schemas/tables/migrations/FTS/triggers preserved
  const preservedSources = await episodes.execute('SELECT COUNT(*) AS c FROM "episode_sources"');
  assert.equal(Number(preservedSources.rows[0]?.c), 1);

  const migrationsCatalog = await catalog.execute('SELECT COUNT(*) AS c FROM "_turso_migrations"');
  assert.equal(Number(migrationsCatalog.rows[0]?.c), TURSO_CATALOG_PRIMARY_MIGRATIONS.length);

  const ftsExists = await catalog.execute(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'catalog_anime_fts'`,
  );
  assert.equal(ftsExists.rows.length, 1);

  const triggerCount = await catalog.execute(
    `SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'trigger'`,
  );
  assert.equal(
    Number(triggerCount.rows[0]?.c),
    Object.keys(TURSO_EXPECTED_TRIGGER_SQL_DEFINITIONS).length,
  );
  assert.ok(TURSO_EXPECTED_FTS5_TABLE_SQL.includes("fts5"));

  // Public Read reconcile after clearing primary DBs succeeds cleanly (empty projections)
  await reconcilePublicReadProjections({
    catalogClientOverride: catalog,
    episodesClientOverride: episodes,
    publicReadClientOverride: publicRead,
    bypassReadinessCache: true,
  });
  const postClearCheck = await validateFourDbConsistency({ catalog, entities, episodes, publicRead });
  assert.equal(postClearCheck.counts.catalog.catalog_anime, 0);
  assert.equal(postClearCheck.counts.entities.catalog_character, 0);
  assert.equal(postClearCheck.counts.episodes.catalog_episode, 0);
  assert.equal(postClearCheck.counts.publicRead.public_anime_projection, 0);

  await Promise.all([catalog.close(), entities.close(), episodes.close(), publicRead.close()]);
});

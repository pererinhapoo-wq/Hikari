import assert from "node:assert/strict";
import test from "node:test";
import { createClient, type Client } from "@libsql/client/node";
import { KitsuApiClient } from "@/lib/kitsu-import/kitsu-client.server";
import { readFileSync } from "node:fs";
import {
  DryRunMutationBlockedError,
  PlaybackReassociationPendingError,
  assertMutationAllowed,
  createReadOnlyClientProxy,
  isExplicitlyAllowedReadOnlySql,
  runKitsuFourDbImport,
} from "@/lib/kitsu-import/importer.server";
import {
  clearEntityWorksCachesForTests,
  getPersonWorks,
  getStudioWorks,
  resolveLocalEntityWorksFirst,
  seedLegacyExternalCacheForTests,
  seedLegacyExternalInFlightForTests,
  setEntityWorksBridgeForTests,
} from "@/lib/entity-works";
import { mapKitsuAnimeBundle } from "@/lib/kitsu-import/mapper";
import {
  parseAndValidateTargetDbs,
  replaceFourDbContent,
  type FourDbBackupManifest,
} from "@/lib/kitsu-import/replace-content.server";
import {
  findOrphanEpisodeSources,
  reassociatePlaybackSnapshot,
  snapshotPlaybackData,
} from "@/lib/kitsu-import/playback-preservation.server";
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

const TEST_BACKUP_SHA256 = "a".repeat(64);

function makeValidBackupManifest(): FourDbBackupManifest {
  const now = new Date().toISOString();
  const dbs = ["hikari-catalog", "hikari-entities", "hikari-episodes", "hikari-public-read"] as const;
  return {
    version: 1,
    createdAt: now,
    entries: dbs.map((db) => ({
      db,
      createdAt: now,
      location: `backups/test/${db}.sql`,
      checksum: TEST_BACKUP_SHA256,
      integrityVerified: true,
      restoreEvidenceLocation: `backups/test/${db}.restore.json`,
      restoreEvidenceChecksum: TEST_BACKUP_SHA256,
      restoreVerifiedAt: now,
      restoreValidationId: `test-restore-${db}`,
      rowCounts: { _turso_migrations: 1 },
      restoreCommandOrProcedure: `restore test dump for ${db}`,
    })),
    backupCreationProcedure: "test fixture: backups generated before execution",
    integrityValidationProcedure: "test fixture: sha256 and isolated restore evidence validated",
    recoveryProcedure: "test fixture: restore from matching four-db backup set",
    crossDatabaseConsistencyStrategy: "test fixture: verify all four databases before publication",
    partialCommitRecoveryProcedure: "test fixture: restore committed primary databases after partial failure",
    publicReadIsolationStrategy: "test fixture: public read is committed last",
  };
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

test("Kitsu anime pagination requires an explicit links.next null to confirm completion", async () => {
  const makeClient = (body: unknown) =>
    new KitsuApiClient({
      fetchImpl: (async () => Response.json(body)) as typeof fetch,
      minDelayMs: 0,
    });

  const shortPageWithoutLinks = await makeClient({
    data: [{ id: "1", type: "anime", attributes: {} }],
    meta: { count: 1 },
  }).fetchAnimePage("/anime?page[offset]=0");
  assert.equal(shortPageWithoutLinks.items.length, 1);
  assert.equal(shortPageWithoutLinks.incompleteResponse, true);

  const shortPageWithoutNext = await makeClient({
    data: [{ id: "1", type: "anime", attributes: {} }],
    links: {},
    meta: { count: 1 },
  }).fetchAnimePage("/anime?page[offset]=0");
  assert.equal(shortPageWithoutNext.incompleteResponse, true);

  const explicitlyCompletePage = await makeClient({
    data: [{ id: "1", type: "anime", attributes: {} }],
    links: { next: null },
    meta: { count: 1 },
  }).fetchAnimePage("/anime?page[offset]=0");
  assert.equal(explicitlyCompletePage.incompleteResponse, false);
  assert.equal(explicitlyCompletePage.nextUrl, null);

  const blankNextPage = await makeClient({
    data: [{ id: "1", type: "anime", attributes: {} }],
    links: { next: "" },
    meta: { count: 1 },
  }).fetchAnimePage("/anime?page[offset]=0");
  assert.equal(blankNextPage.incompleteResponse, true);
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

  const report = await runKitsuFourDbImportWithVerifiedTestBackup({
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
    () => runKitsuFourDbImportWithVerifiedTestBackup({ dryRun: false, confirm: false, kitsuClient, dbClients: { catalog, entities, episodes } }),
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

  const firstRun = await runKitsuFourDbImportWithVerifiedTestBackup({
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
  assert.equal(epRow.rows[0]?.title, "Antigo");
  assert.equal(epRow.rows[0]?.videoUrl, "https://player.hikari.local/stream/ep1.m3u8");
  assert.equal(epRow.rows[0]?.audio, "dub");
  assert.equal(Number(epRow.rows[0]?.opening_start_seconds), 90);

  // Verify idempotent re-run produces identical counts
  const secondRun = await runKitsuFourDbImportWithVerifiedTestBackup({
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
  const resumedRun = await runKitsuFourDbImportWithVerifiedTestBackup({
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
  assert.equal(resumedRun.publicReadReconciled, true);
  assert.equal(resumedRun.publicReadConsistent, true);

  // Verify Public Read dry-run plan detects manual drift before reconciling
  await catalog.execute({
    sql: `UPDATE "catalog_anime" SET "updatedAt" = '2099-01-01T00:00:00.000Z' WHERE "id" = 'kitsu-2'`,
    args: [],
  });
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

  // Test duplicate detection if a legacy entity table exists and holds rows inside hikari-catalog
  await catalog.execute(`
    CREATE TABLE IF NOT EXISTS "catalog_studio" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "name" TEXT NOT NULL UNIQUE
    )
  `);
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
      backupManifest: makeValidBackupManifest(),
      backupFilesVerified: true,
    },
  );
  assert.equal(replaceExec.mode, "EXECUTE");
  assert.equal(replaceExec.totalRowsDeleted, 0); // Reconciliação segura nunca remove registros Hikari exclusivos.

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

  // Safe reconciliation preserves primary rows; Public Read remains consistent with them.
  await reconcilePublicReadProjections({
    catalogClientOverride: catalog,
    episodesClientOverride: episodes,
    publicReadClientOverride: publicRead,
    bypassReadinessCache: true,
  });
  // Verify catalog_episode with playback URL & episode_sources WAS preserved (never deleted!)
  const postClearCheck = await validateFourDbConsistency({ catalog, entities, episodes, publicRead });
  assert.equal(postClearCheck.counts.catalog.catalog_anime, 2);
  assert.equal(postClearCheck.counts.entities.catalog_character, 1);
  assert.equal(postClearCheck.counts.episodes.catalog_episode, 2);
  assert.equal(postClearCheck.counts.episodes.episode_sources, 1);
  assert.equal(postClearCheck.counts.publicRead.public_anime_projection, 2);

  await Promise.all([catalog.close(), entities.close(), episodes.close(), publicRead.close()]);
});

test("Preserves videoUrl..videoUrl5 and episode_sources during cleanup, safely reassociates via verified IDs, and detects orphans", async () => {
  const catalog = await createHikariCatalogDb();
  const entities = await createHikariEntitiesDb();
  const episodes = await createHikariEpisodesDb();
  const publicRead = await createHikariPublicReadDb();

  // Seed anime + 3 episodes:
  // - ep1 has ALL 5 videoUrl slots + audio + opening + episode_sources (MUST be preserved!)
  // - ep2 has NO playback URLs and NO sources (safe to delete on cleanup)
  // - ep3 uses a legacy ID + verified kitsuId (reassociated safely via kitsuId+season+number!)
  await catalog.execute(
    `INSERT INTO "catalog_anime" ("id", "title", "kitsuId", "genres") VALUES ('kitsu-1', 'Cowboy Bebop', 1, '[]')`,
  );
  await catalog.execute(
    `INSERT INTO "catalog_anime" ("id", "title", "kitsuId", "genres") VALUES ('legacy-trigun', 'Trigun', 2, '[]')`,
  );

  await episodes.execute(
    `INSERT INTO "catalog_season" ("animeId", "number", "title", "position") VALUES ('kitsu-1', 1, 'T1', 0)`,
  );
  await episodes.execute(
    `INSERT INTO "catalog_season" ("animeId", "number", "title", "position") VALUES ('legacy-trigun', 1, 'T1', 0)`,
  );
  await episodes.execute(
    `INSERT INTO "catalog_episode" (
      "id", "animeId", "seasonNumber", "number", "title",
      "videoUrl", "videoUrl2", "videoUrl3", "videoUrl4", "videoUrl5",
      "audio", "opening_start_seconds", "opening_end_seconds", "badge_lancamento", "published"
    ) VALUES (
      'kitsu-ep-1-1', 'kitsu-1', 1, 1, 'Ep 1',
      'https://hikari.cdn/v1.m3u8', 'https://hikari.cdn/v2.m3u8',
      'https://hikari.cdn/v3.m3u8', 'https://hikari.cdn/v4.m3u8', 'https://hikari.cdn/v5.m3u8',
      'dub', 85, 175, 1, 1
    )`,
  );
  await episodes.execute(
    `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "published")
     VALUES ('kitsu-ep-1-2', 'kitsu-1', 1, 2, 'Sem player', 1)`,
  );
  await episodes.execute(
    `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "videoUrl", "audio", "published")
     VALUES ('legacy-ep-trigun-1', 'legacy-trigun', 1, 1, 'Trigun Legacy Ep 1', 'https://hikari.cdn/trigun1.m3u8', 'sub', 1)`,
  );
  await episodes.execute(
    `INSERT INTO "episode_sources" ("id", "episode_id", "provider", "lang", "url_path", "status")
     VALUES ('src-ep1', 'kitsu-ep-1-1', 'hikari', 'dub', '/v1.m3u8', 'active')`,
  );
  await episodes.execute(
    `INSERT INTO "episode_sources" ("id", "episode_id", "provider", "lang", "url_path", "status")
     VALUES ('src-legacy-trigun', 'legacy-ep-trigun-1', 'hikari', 'sub', '/trigun1.m3u8', 'active')`,
  );
  // Seed an orphan source with unverified ID
  await episodes.execute(
    `INSERT INTO "episode_sources" ("id", "episode_id", "provider", "lang", "url_path", "status")
     VALUES ('src-orphan-unverified', 'unknown-ep-999', 'hikari', 'sub', '/orphan.m3u8', 'active')`,
  );

  // Capture snapshot before cleanup
  const snap = await snapshotPlaybackData(episodes, catalog);
  assert.equal(snap.episodes.length, 2);
  assert.equal(snap.sources.length, 3);
  assert.equal(snap.totalPlayableUrls, 6);

  // Cleanup preserves every Hikari-only episode, including ep2 without playback URLs, and ALL episode_sources.
  const report = await replaceFourDbContent(
    { catalog, entities, episodes, publicRead },
    {
      dryRun: false,
      confirm: true,
      targetConfirm: "FOUR_DBS",
      only: ["hikari-episodes"],
      preservePlaybackSources: true,
      backupManifest: makeValidBackupManifest(),
      backupFilesVerified: true,
    },
  );
  assert.equal(report.crossDatabaseAtomicity, false);
  assert.equal(report.haltedOnError, false);

  const ep1After = await episodes.execute(
    `SELECT "videoUrl", "videoUrl2", "videoUrl3", "videoUrl4", "videoUrl5", "audio", "opening_start_seconds", "opening_end_seconds", "badge_lancamento"
     FROM "catalog_episode" WHERE "id" = 'kitsu-ep-1-1'`,
  );
  assert.equal(ep1After.rows.length, 1);
  assert.equal(ep1After.rows[0]?.videoUrl, "https://hikari.cdn/v1.m3u8");
  assert.equal(ep1After.rows[0]?.videoUrl2, "https://hikari.cdn/v2.m3u8");
  assert.equal(ep1After.rows[0]?.videoUrl3, "https://hikari.cdn/v3.m3u8");
  assert.equal(ep1After.rows[0]?.videoUrl4, "https://hikari.cdn/v4.m3u8");
  assert.equal(ep1After.rows[0]?.videoUrl5, "https://hikari.cdn/v5.m3u8");
  assert.equal(ep1After.rows[0]?.audio, "dub");
  assert.equal(Number(ep1After.rows[0]?.opening_start_seconds), 85);
  assert.equal(Number(ep1After.rows[0]?.opening_end_seconds), 175);
  assert.equal(Number(ep1After.rows[0]?.badge_lancamento), 1);

  const ep2After = await episodes.execute(
    `SELECT "id" FROM "catalog_episode" WHERE "id" = 'kitsu-ep-1-2'`,
  );
  assert.equal(ep2After.rows.length, 1);

  // Now simulate canonical Trigun anime replacing legacy-trigun with kitsuId=2
  await catalog.execute(`DELETE FROM "catalog_anime" WHERE "id" = 'legacy-trigun'`);
  await catalog.execute(
    `INSERT INTO "catalog_anime" ("id", "title", "kitsuId", "genres") VALUES ('kitsu-2', 'Trigun', 2, '[]')`,
  );
  // Simulate restoring from backup onto newly imported canonical episode row (legacy-ep-trigun-1 replaced by kitsu-ep-2-1)
  await episodes.execute(`DELETE FROM "catalog_episode" WHERE "id" = 'legacy-ep-trigun-1'`);
  await episodes.execute(
    `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "published")
     VALUES ('kitsu-ep-2-1', 'kitsu-2', 1, 1, 'The $$60 Billion Man', 1)`,
  );

  // Reassociate using verified kitsuId + seasonNumber + number (never episode number alone!)
  const reassoc = await reassociatePlaybackSnapshot(snap, {
    episodesClient: episodes,
    catalogClient: catalog,
    dryRun: false,
  });
  assert.equal(reassoc.matchedByExactId, 1);
  assert.equal(reassoc.matchedByKitsuIdSeasonNumber, 1);
  assert.equal(reassoc.sourcesReassociated, 1);

  const trigunNew = await episodes.execute(
    `SELECT "videoUrl", "audio" FROM "catalog_episode" WHERE "id" = 'kitsu-ep-2-1'`,
  );
  assert.equal(trigunNew.rows[0]?.videoUrl, "https://hikari.cdn/trigun1.m3u8");
  assert.equal(trigunNew.rows[0]?.audio, "sub");

  const remappedSrc = await episodes.execute(
    `SELECT "episode_id" FROM "episode_sources" WHERE "id" = 'src-legacy-trigun'`,
  );
  assert.equal(remappedSrc.rows[0]?.episode_id, "kitsu-ep-2-1");

  // Unverified orphan MUST NOT be discarded — must remain preserved and reported!
  const orphans = await findOrphanEpisodeSources(episodes);
  assert.deepEqual(orphans, ["src-orphan-unverified"]);
  assert.equal(reassoc.ok, false);
  assert.ok(
    reassoc.pendingReassociation.some((p) => p.id === "src-orphan-unverified"),
  );

  // Test independent season/episode read from hikari-episodes with zero external fetch
  const prevFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error("External fetch forbidden");
  }) as typeof fetch;
  try {
    const seasons = await episodes.execute(
      `SELECT "animeId", "number" FROM "catalog_season" WHERE "animeId" = 'kitsu-1'`,
    );
    assert.equal(seasons.rows.length, 1);
  } finally {
    globalThis.fetch = prevFetch;
  }

  await Promise.all([catalog.close(), entities.close(), episodes.close(), publicRead.close()]);
});

test("Transactional cleanup rolls back failing DB, halts before subsequent DBs, rejects invalid targets and incompatible schema", async () => {
  // Invalid --only targets MUST be rejected (never treated as "all 4 DBs")
  assert.throws(() => parseAndValidateTargetDbs([]), /Destino inválido/);
  assert.throws(() => parseAndValidateTargetDbs(["invalid-db"]), /Destino inválido/);
  assert.throws(() => parseAndValidateTargetDbs(["hikari-catalog", ""]), /Destino inválido/);

  const catalog = await createHikariCatalogDb();
  const entities = await createHikariEntitiesDb();
  const episodes = await createHikariEpisodesDb();
  const publicRead = await createHikariPublicReadDb();

  // Incompatible schema aborts BEFORE deleting anything in any DB
  const badDb = createClient({ url: ":memory:" });
  await catalog.execute(
    `INSERT INTO "catalog_anime" ("id", "title", "kitsuId", "genres") VALUES ('kitsu-1', 'Test', 1, '[]')`,
  );
  await assert.rejects(
    () =>
      replaceFourDbContent(
        { catalog, entities: badDb, episodes, publicRead },
        { dryRun: false, confirm: true, targetConfirm: "FOUR_DBS", backupManifest: makeValidBackupManifest(), backupFilesVerified: true },
      ),
    /schema incompatível/,
  );
  const stillThere = await catalog.execute('SELECT COUNT(*) AS c FROM "catalog_anime"');
  assert.equal(Number(stillThere.rows[0]?.c), 1);

  // Seed data across entities & catalog, then inject failure inside hikari-entities
  await entities.execute(`INSERT INTO "catalog_character" ("id", "name") VALUES ('c1', 'Spike')`);
  await entities.execute(`INSERT INTO "anime_character" ("animeId", "characterId", "role") VALUES ('kitsu-1', 'c1', 'main')`);
  await publicRead.execute(
    `INSERT INTO "public_anime_projection" ("anime_id", "title") VALUES ('kitsu-1', 'Test')`,
  );

  const partialReport = await replaceFourDbContent(
    { catalog, entities, episodes, publicRead },
    {
      dryRun: false,
      confirm: true,
      targetConfirm: "FOUR_DBS",
      backupManifest: makeValidBackupManifest(),
      backupFilesVerified: true,
      onBeforeDeleteTable: (db, table) => {
        if (db === "hikari-entities" && table === "catalog_character") {
          throw new Error("Simulated libSQL failure mid-transaction");
        }
      },
    },
  );

  assert.equal(partialReport.crossDatabaseAtomicity, false);
  assert.equal(partialReport.haltedOnError, true);

  const statusByDb = Object.fromEntries(
    partialReport.dbReports.map((r) => [r.db, r.status]),
  );
  assert.equal(statusByDb["hikari-catalog"], "committed");
  assert.equal(statusByDb["hikari-entities"], "rolled_back");
  assert.equal(statusByDb["hikari-episodes"], "not_started");
  assert.equal(statusByDb["hikari-public-read"], "not_started");

  // Verify rollback actually restored anime_character inside hikari-entities!
  const charRelAfterRollback = await entities.execute(
    'SELECT COUNT(*) AS c FROM "anime_character"',
  );
  assert.equal(Number(charRelAfterRollback.rows[0]?.c), 1);

  // Verify hikari-catalog was NEVER touched after halt!
  const catAfterHalt = await catalog.execute('SELECT COUNT(*) AS c FROM "catalog_anime"');
  assert.equal(Number(catAfterHalt.rows[0]?.c), 1);

  // Test invalid importer parameters are rejected
  await assert.rejects(
    () => runKitsuFourDbImportWithVerifiedTestBackup({ maxPages: 0 }),
    /maxPages inválido/,
  );
  await assert.rejects(
    () => runKitsuFourDbImportWithVerifiedTestBackup({ animeIds: [] }),
    /animeIds inválido/,
  );
  await assert.rejects(
    () => runKitsuFourDbImportWithVerifiedTestBackup({ animeIds: [-5] }),
    /animeIds inválido/,
  );

  await Promise.all([
    catalog.close(),
    entities.close(),
    episodes.close(),
    publicRead.close(),
    badDb.close(),
  ]);
});

test("Correction 1: cleanup protects episodes with exclusively audio, opening_start/end, badges, or hikari_player_episode_id", async () => {
  const catalog = await createHikariCatalogDb();
  const entities = await createHikariEntitiesDb();
  const episodes = await createHikariEpisodesDb();
  const publicRead = await createHikariPublicReadDb();

  // Add hikari_player_episode_id to test full-schema dynamic detection too
  await episodes.execute(
    `ALTER TABLE "catalog_episode" ADD COLUMN "hikari_player_episode_id" TEXT`,
  );

  const inserts = [
    // Episode with only its required identifying fields (preserve conservatively)
    `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title") VALUES ('ep-empty', 'kitsu-1', 1, 1, 'Empty')`,
    // Exclusively audio
    `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "audio") VALUES ('ep-audio', 'kitsu-1', 1, 2, 'Audio only', 'dub')`,
    // Exclusively opening_start_seconds
    `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "opening_start_seconds") VALUES ('ep-op-start', 'kitsu-1', 1, 3, 'OpStart only', 88)`,
    // Exclusively opening_end_seconds
    `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "opening_end_seconds") VALUES ('ep-op-end', 'kitsu-1', 1, 4, 'OpEnd only', 178)`,
    // Exclusively badge_lancamento
    `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "badge_lancamento") VALUES ('ep-badge-l', 'kitsu-1', 1, 5, 'Badge L', 1)`,
    // Exclusively badge_novo
    `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "badge_novo") VALUES ('ep-badge-n', 'kitsu-1', 1, 6, 'Badge N', 1)`,
    // Exclusively badge_final
    `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "badge_final") VALUES ('ep-badge-f', 'kitsu-1', 1, 7, 'Badge F', 1)`,
    // Exclusively hikari_player_episode_id
    `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "hikari_player_episode_id") VALUES ('ep-player-id', 'kitsu-1', 1, 8, 'Player ID only', 'hp-999')`,
  ];
  for (const sql of inserts) await episodes.execute(sql);

  const dry = await replaceFourDbContent(
    { catalog, entities, episodes, publicRead },
    { only: ["hikari-episodes"], preservePlaybackSources: true },
  );
  const dryEpTable = dry.tables.find((t) => t.table === "catalog_episode");
  assert.equal(dryEpTable?.rowsBefore, 8);
  assert.equal(dryEpTable?.rowsPreserved, 8);

  await replaceFourDbContent(
    { catalog, entities, episodes, publicRead },
    {
      dryRun: false,
      confirm: true,
      targetConfirm: "FOUR_DBS",
      only: ["hikari-episodes"],
      preservePlaybackSources: true,
      backupManifest: makeValidBackupManifest(),
      backupFilesVerified: true,
    },
  );

  const remaining = await episodes.execute(
    `SELECT "id" FROM "catalog_episode" ORDER BY "number"`,
  );
  const ids = remaining.rows.map((r) => String(r.id));
  assert.deepEqual(ids, [
    "ep-empty",
    "ep-audio",
    "ep-op-start",
    "ep-op-end",
    "ep-badge-l",
    "ep-badge-n",
    "ep-badge-f",
    "ep-player-id",
  ]);

  await Promise.all([catalog.close(), entities.close(), episodes.close(), publicRead.close()]);
});

test("Corrections 2 & 3: canonical reassociation beats stale ID, detects ambiguity & missing catalog anime, and idempotently recreates deleted episode_sources with all 17 columns", async () => {
  const catalog = await createHikariCatalogDb();
  const episodes = await createHikariEpisodesDb();

  await catalog.execute(
    `INSERT INTO "catalog_anime" ("id", "title", "kitsuId", "genres") VALUES ('kitsu-10', 'Canon Anime', 10, '[]')`,
  );
  // Seed legacy episode + FULL 17-column episode_sources row
  await episodes.execute(
    `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "videoUrl", "audio", "opening_start_seconds", "opening_end_seconds", "badge_novo", "published")
     VALUES ('legacy-ep-10-1', 'legacy-10', 1, 1, 'Legacy Ep', 'https://hikari.cdn/10-1.m3u8', 'dub', 42, 132, 1, 1)`,
  );
  await episodes.execute(
    `INSERT INTO "episode_sources" (
       "id", "episode_id", "provider", "external_id", "lang", "quality", "priority", "status",
       "fail_count", "last_checked_at", "name_path", "url_path", "img_url", "page_url", "direct_url", "resolved_at", "created_at"
     ) VALUES (
       'src-full-17', 'legacy-ep-10-1', 'hikari-hls', 'ext-10-1', 'dub', '1080p', 10, 'active',
       2, '2026-01-01T00:00:00.000Z', 'canon/ep1', '/10-1.m3u8', 'https://img/1.jpg', 'https://page/1', 'https://direct/1.m3u8', '2026-01-02T00:00:00.000Z', '2025-12-31T00:00:00.000Z'
     )`,
  );
  // Seed an episode whose anime does NOT exist in hikari-catalog
  await episodes.execute(
    `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "videoUrl", "published")
     VALUES ('ghost-ep-1', 'missing-anime-999', 1, 1, 'Ghost Ep', 'https://hikari.cdn/ghost.m3u8', 1)`,
  );
  await episodes.execute(
    `INSERT INTO "episode_sources" ("id", "episode_id", "provider", "lang", "url_path", "status")
     VALUES ('src-ghost', 'ghost-ep-1', 'hikari', 'sub', '/ghost.m3u8', 'active')`,
  );

  // Capture snapshot while legacy-ep-10-1 belongs to kitsuId=10 (via temporary catalog row)
  await catalog.execute(
    `INSERT INTO "catalog_anime" ("id", "title", "kitsuId", "genres") VALUES ('legacy-10', 'Legacy Anime', 99910, '[]')`,
  );
  await catalog.execute(`DELETE FROM "catalog_anime" WHERE "id" = 'legacy-10'`);
  // Insert canonical episode kitsu-ep-10-1 while legacy-ep-10-1 STILL exists!
  await episodes.execute(
    `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "published")
     VALUES ('kitsu-ep-10-1', 'kitsu-10', 1, 1, 'Canonical Ep 1', 1)`,
  );
  // Take snapshot with kitsuId=10 explicitly set on legacy-ep-10-1
  const snapshot = await snapshotPlaybackData(episodes, catalog);
  const legacyEpSnap = snapshot.episodes.find((e) => e.id === "legacy-ep-10-1")!;
  legacyEpSnap.kitsuId = 10;

  // Simulate DELETION of src-full-17 from episode_sources before restore
  await episodes.execute(`DELETE FROM "episode_sources" WHERE "id" = 'src-full-17'`);
  const beforeRestore = await episodes.execute(
    `SELECT COUNT(*) AS c FROM "episode_sources" WHERE "id" = 'src-full-17'`,
  );
  assert.equal(Number(beforeRestore.rows[0]?.c), 0);

  // Restore with canonicalEpisodeIds containing kitsu-ep-10-1 (NOT legacy-ep-10-1!)
  const restore1 = await reassociatePlaybackSnapshot(snapshot, {
    episodesClient: episodes,
    catalogClient: catalog,
    canonicalEpisodeIds: new Set(["kitsu-ep-10-1"]),
    dryRun: false,
  });

  // MUST prefer canonical kitsu-ep-10-1 over stale existing legacy-ep-10-1
  assert.equal(restore1.matchedByKitsuIdSeasonNumber, 1);
  assert.equal(restore1.sourcesRecreated, 1);
  assert.equal(restore1.sourcesReassociated, 1);
  assert.equal(restore1.ok, false); // ghost source belongs to missing anime in catalog

  // Verify ALL 17 columns were recreated and reassociated onto kitsu-ep-10-1
  const recreated = await episodes.execute(
    `SELECT * FROM "episode_sources" WHERE "id" = 'src-full-17'`,
  );
  assert.equal(recreated.rows.length, 1);
  const r = recreated.rows[0] as Record<string, unknown>;
  assert.equal(r.episode_id, "kitsu-ep-10-1");
  assert.equal(r.provider, "hikari-hls");
  assert.equal(r.external_id, "ext-10-1");
  assert.equal(r.lang, "dub");
  assert.equal(r.quality, "1080p");
  assert.equal(Number(r.priority), 10);
  assert.equal(r.status, "active");
  assert.equal(Number(r.fail_count), 2);
  assert.equal(r.last_checked_at, "2026-01-01T00:00:00.000Z");
  assert.equal(r.name_path, "canon/ep1");
  assert.equal(r.url_path, "/10-1.m3u8");
  assert.equal(r.img_url, "https://img/1.jpg");
  assert.equal(r.page_url, "https://page/1");
  assert.equal(r.direct_url, "https://direct/1.m3u8");
  assert.equal(r.resolved_at, "2026-01-02T00:00:00.000Z");
  assert.equal(r.created_at, "2025-12-31T00:00:00.000Z");

  // Verify ghost episode/source is reported as anime_missing_in_catalog & orphan
  assert.ok(
    restore1.pendingReassociation.some(
      (p) => p.id === "ghost-ep-1" && p.reason === "anime_missing_in_catalog",
    ),
  );
  assert.ok(restore1.orphanEpisodeSourceIds.includes("src-ghost"));

  // Idempotency: running restore a second time creates 0 duplicates
  const restore2 = await reassociatePlaybackSnapshot(snapshot, {
    episodesClient: episodes,
    catalogClient: catalog,
    canonicalEpisodeIds: new Set(["kitsu-ep-10-1"]),
    dryRun: false,
  });
  assert.equal(restore2.sourcesRecreated, 0);
  const countAfterTwice = await episodes.execute(
    `SELECT COUNT(*) AS c FROM "episode_sources" WHERE "id" = 'src-full-17'`,
  );
  assert.equal(Number(countAfterTwice.rows[0]?.c), 1);

  // Ambiguity detection: two canonical episodes matching the same (kitsuId, seasonNumber, number)
  // (simulate a legacy/unindexed catalog returning two candidate anime IDs for kitsuId=10)
  await episodes.execute(
    `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "published")
     VALUES ('kitsu-ep-10-dup-1', 'kitsu-10-dup', 1, 1, 'Dup Canonical', 1)`,
  );
  const ambiguousCatalogClient = {
    execute: async () => ({
      columns: ["id", "kitsuId"],
      columnTypes: ["TEXT", "INTEGER"],
      rows: [
        { id: "kitsu-10", kitsuId: 10 },
        { id: "kitsu-10-dup", kitsuId: 10 },
      ],
      rowsAffected: 0,
      lastInsertRowid: undefined,
    }),
  } as unknown as Client;
  const ambigReport = await reassociatePlaybackSnapshot(snapshot, {
    episodesClient: episodes,
    catalogClient: ambiguousCatalogClient,
    canonicalEpisodeIds: new Set(["kitsu-ep-10-1", "kitsu-ep-10-dup-1"]),
    dryRun: true,
  });
  assert.ok(ambigReport.ambiguousMatches.length >= 1);
  assert.equal(ambigReport.ok, false);

  await Promise.all([catalog.close(), episodes.close()]);
});

test("Correction 4: Entity Works fails closed with zero external fallback when 4-DB runtime errors", async () => {
  const prevFetch = globalThis.fetch;
  let fetchCalled = false;
  globalThis.fetch = (async () => {
    fetchCalled = true;
    throw new Error("External Tenrai/Kitsu HTTP forbidden");
  }) as typeof fetch;

  try {
    // Case A: Server fn throws AND config check reports configured: true → handled with error, ZERO external fallback
    const resConfigured = await resolveLocalEntityWorksFirst(
      async () => {
        throw new Error("Simulated Turso outage");
      },
      { kind: "studio", name: "Sunrise", studioAnimes: [] },
      {
        bridgeLoader: async () => ({
          fetchStudioWorksFromDb: async () => {
            throw new Error("Simulated Turso outage");
          },
          fetchPersonWorksFromDb: async () => {
            throw new Error("Simulated Turso outage");
          },
          fetchEntitiesRuntimeConfigured: async () => ({ configured: true }),
        }),
      },
    );
    assert.equal(resConfigured.handled, true);
    if (resConfigured.handled) {
      assert.ok(resConfigured.data.error);
      assert.deepEqual(resConfigured.data.studioAnimes, []);
    }
    assert.equal(fetchCalled, false);

    // Case B: Both server fn AND config check throw → fail closed (ZERO external fallback)
    const resUnknown = await resolveLocalEntityWorksFirst(
      async () => {
        throw new Error("Network failure");
      },
      { kind: "dublador", name: "Koichi Yamadera", dubladorWorks: [] },
      {
        bridgeLoader: async () => ({
          fetchStudioWorksFromDb: async () => {
            throw new Error("Network failure");
          },
          fetchPersonWorksFromDb: async () => {
            throw new Error("Network failure");
          },
          fetchEntitiesRuntimeConfigured: async () => {
            throw new Error("Status unavailable");
          },
        }),
      },
    );
    assert.equal(resUnknown.handled, true);
    if (resUnknown.handled) {
      assert.ok(resUnknown.data.error);
    }
    assert.equal(fetchCalled, false);

    // Case C: Server fn throws AND server explicitly confirms { configured: false } → legacy path permitted
    const resNotConfigured = await resolveLocalEntityWorksFirst(
      async () => {
        throw new Error("No 4-DB");
      },
      { kind: "studio", name: "Sunrise", studioAnimes: [] },
      {
        bridgeLoader: async () => ({
          fetchStudioWorksFromDb: async () => {
            throw new Error("No 4-DB");
          },
          fetchPersonWorksFromDb: async () => {
            throw new Error("No 4-DB");
          },
          fetchEntitiesRuntimeConfigured: async () => ({ configured: false }),
        }),
      },
    );
    assert.equal(resNotConfigured.handled, false);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test("Audit follow-up #1 & #4: zero .server imports in entity-works.ts; real getStudioWorks/getPersonWorks check 4-DB before external cache, on SSR, and on RPC failure", async () => {
  // 1. Static client-bundle safety check (TanStack Start build requirement)
  const entityWorksSrc = readFileSync("src/lib/entity-works.ts", "utf8");
  assert.equal(
    /\.server\b/.test(entityWorksSrc),
    false,
    "src/lib/entity-works.ts must NOT import or reference any *.server.* module",
  );
  const fnBridgeSrc = readFileSync("src/lib/entity-works.functions.ts", "utf8");
  const topImports = (fnBridgeSrc.split("export const")[0] ?? "").replace(
    /\/\*[\s\S]*?\*\/|\/\/.*$/gm,
    "",
  );
  assert.equal(
    /\.server\b/.test(topImports),
    false,
    "src/lib/entity-works.functions.ts must NOT import *.server.* at top level",
  );

  // Confirm we are running in SSR/Node (window === undefined)
  assert.equal(typeof (globalThis as { window?: unknown }).window, "undefined");

  const prevFetch = globalThis.fetch;
  let fetchCalled = 0;
  globalThis.fetch = (async () => {
    fetchCalled += 1;
    throw new Error("External HTTP must not be called");
  }) as typeof fetch;

  try {
    clearEntityWorksCachesForTests();

    // Seed stale legacy_external cache BEFORE verifying 4-DB runtime
    seedLegacyExternalCacheForTests("studio", "Sunrise", {
      kind: "studio",
      name: "Sunrise",
      studioAnimes: [{ id: "legacy-mal-1", title: "Stale External" }],
    });
    seedLegacyExternalCacheForTests("person", "Koichi Yamadera", {
      kind: "dublador",
      name: "Koichi Yamadera",
      dubladorWorks: [
        {
          id: "legacy-va-1",
          anime: { id: "legacy-mal-1", title: "Stale External VA" },
          character: { name: "Old Spike" },
        },
      ],
    });

    // Bridge returns 4-DB configured data — MUST ignore stale legacy_external cache even on SSR!
    setEntityWorksBridgeForTests({
      fetchStudioWorksFromDb: async () => ({
        configured: true,
        data: {
          kind: "studio",
          name: "Sunrise",
          studioAnimes: [{ id: "kitsu-1", title: "Local 4-DB Bebop" }],
        },
      }),
      fetchPersonWorksFromDb: async () => ({
        configured: true,
        data: {
          kind: "dublador",
          name: "Koichi Yamadera",
          dubladorWorks: [
            {
              id: "kitsu-va-1",
              anime: { id: "kitsu-1", title: "Local 4-DB Bebop" },
              character: { name: "Spike Spiegel" },
            },
          ],
        },
      }),
      fetchEntitiesRuntimeConfigured: async () => ({ configured: true }),
    });

    const studioLocal = await getStudioWorks("Sunrise");
    assert.equal(studioLocal.studioAnimes?.[0]?.id, "kitsu-1");
    assert.equal(fetchCalled, 0);

    const personLocal = await getPersonWorks("Koichi Yamadera", null, "dublador");
    assert.equal(personLocal.dubladorWorks?.[0]?.anime.id, "kitsu-1");
    assert.equal(fetchCalled, 0);

    // Clear caches and simulate RPC failure while 4-DB IS configured (SSR)
    clearEntityWorksCachesForTests();
    seedLegacyExternalCacheForTests("studio", "Bones", {
      kind: "studio",
      name: "Bones",
      studioAnimes: [{ id: "legacy-bones", title: "Stale Bones" }],
    });
    setEntityWorksBridgeForTests({
      fetchStudioWorksFromDb: async () => {
        throw new Error("RPC failure");
      },
      fetchPersonWorksFromDb: async () => {
        throw new Error("RPC failure");
      },
      fetchEntitiesRuntimeConfigured: async () => ({ configured: true }),
    });

    const studioErr = await getStudioWorks("Bones");
    assert.ok(studioErr.error);
    assert.deepEqual(studioErr.studioAnimes, []);
    assert.equal(fetchCalled, 0);

    const personErr = await getPersonWorks("Yutaka Nakamura", null, "staff");
    assert.ok(personErr.error);
    assert.deepEqual(personErr.staffWorks, []);
    assert.equal(fetchCalled, 0);

    // Only when server explicitly confirms { configured: false } is legacy cache permitted
    setEntityWorksBridgeForTests({
      fetchStudioWorksFromDb: async () => ({ configured: false, data: null }),
      fetchPersonWorksFromDb: async () => ({ configured: false, data: null }),
      fetchEntitiesRuntimeConfigured: async () => ({ configured: false }),
    });
    const studioLegacyCache = await getStudioWorks("Bones");
    assert.equal(studioLegacyCache.studioAnimes?.[0]?.id, "legacy-bones");
    assert.equal(fetchCalled, 0);
  } finally {
    setEntityWorksBridgeForTests(null);
    clearEntityWorksCachesForTests();
    globalThis.fetch = prevFetch;
  }
});

test("Audit follow-up #2 & #3: deleted sources without valid target are NOT recreated, and pending reassociation blocks import completion & Public Read rebuild", async () => {
  const catalog = await createHikariCatalogDb();
  const entities = await createHikariEntitiesDb();
  const episodes = await createHikariEpisodesDb();
  const publicRead = await createHikariPublicReadDb();
  resetTursoCatalogReadinessCacheForTests();

  // Backup snapshot containing a source pointing to an episode whose anime does NOT exist
  const unresolvedSnapshot = {
    capturedAt: new Date().toISOString(),
    episodes: [
      {
        id: "old-unresolved-ep",
        animeId: "missing-anime-404",
        seasonNumber: 1,
        number: 1,
        title: "Missing Anime Ep",
        videoUrl: "https://hikari.cdn/missing.m3u8",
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
        kitsuId: null,
        malId: null,
        anilistId: null,
      },
    ],
    sources: [
      {
        id: "src-must-not-recreate",
        episode_id: "old-unresolved-ep",
        provider: "hikari",
        external_id: "ext-missing",
        lang: "sub",
        quality: "1080p",
        priority: 1,
        status: "active",
        url_path: "/missing.m3u8",
        page_url: null,
        direct_url: null,
      },
    ],
    totalPlayableUrls: 1,
  };

  // Direct reassociatePlaybackSnapshot check: MUST NOT recreate src-must-not-recreate!
  const reReport = await reassociatePlaybackSnapshot(unresolvedSnapshot, {
    episodesClient: episodes,
    catalogClient: catalog,
    dryRun: false,
  });
  assert.equal(reReport.sourcesRecreated, 0);
  assert.equal(reReport.sourcesSkippedUnresolved, 1);
  assert.equal(reReport.ok, false);
  assert.ok(
    reReport.pendingReassociation.some(
      (p) => p.kind === "episode_source" && p.id === "src-must-not-recreate",
    ),
  );
  const recreatedRows = await episodes.execute(
    `SELECT COUNT(*) AS c FROM "episode_sources" WHERE "id" = 'src-must-not-recreate'`,
  );
  assert.equal(Number(recreatedRows.rows[0]?.c), 0);

  // Full importer DRY-RUN check: completed=false, ok=false, blockingIssues non-empty
  const { mockFetch } = createMockKitsuFetch();
  const kitsuClient = new KitsuApiClient({ fetchImpl: mockFetch, minDelayMs: 0 });
  const dryBlocked = await runKitsuFourDbImportWithVerifiedTestBackup({
    dryRun: true,
    kitsuClient,
    dbClients: { catalog, entities, episodes, publicRead },
    playbackSnapshot: unresolvedSnapshot,
  });
  assert.equal(dryBlocked.completed, false);
  assert.equal(dryBlocked.ok, false);
  assert.ok(dryBlocked.blockingIssues.length > 0);
  assert.equal(dryBlocked.publicReadReconciled, false);

  // Full importer EXECUTE check: MUST throw PlaybackReassociationPendingError, keep checkpoint.completed=false, and NOT rebuild Public Read!
  let lastCheckpointCompleted = true;
  await assert.rejects(
    () =>
      runKitsuFourDbImportWithVerifiedTestBackup({
        dryRun: false,
        confirm: true,
        kitsuClient,
        dbClients: { catalog, entities, episodes, publicRead },
        playbackSnapshot: unresolvedSnapshot,
        onCheckpoint: (cp) => {
          lastCheckpointCompleted = cp.completed;
        },
      }),
    (err: unknown) => {
      assert.ok(err instanceof PlaybackReassociationPendingError);
      assert.equal(err.report.completed, false);
      assert.equal(err.report.ok, false);
      assert.equal(err.report.publicReadReconciled, false);
      assert.ok(err.blockingIssues.includes("reassociation_not_ok"));
      assert.ok(err.blockingIssues.some((b) => b.startsWith("skipped_unresolved_sources:")));
      return true;
    },
  );
  assert.equal(lastCheckpointCompleted, false);

  // Public Read MUST remain empty (reconciliation blocked because import had pending issues!)
  const prCount = await publicRead.execute(
    `SELECT COUNT(*) AS c FROM "public_anime_projection"`,
  );
  assert.equal(Number(prCount.rows[0]?.c), 0);

  // Verify unresolved source was NEVER inserted into episode_sources
  const srcCount = await episodes.execute(
    `SELECT COUNT(*) AS c FROM "episode_sources" WHERE "id" = 'src-must-not-recreate'`,
  );
  assert.equal(Number(srcCount.rows[0]?.c), 0);

  await Promise.all([catalog.close(), entities.close(), episodes.close(), publicRead.close()]);
});

test("Correction 5: DRY-RUN is structurally read-only (blocks CTE writes, multi-statement, ATTACH, PRAGMA write, batch, transaction)", async () => {
  // Explicit allowlist passes valid reads
  assert.equal(isExplicitlyAllowedReadOnlySql(`SELECT COUNT(*) FROM "catalog_anime"`), true);
  assert.equal(isExplicitlyAllowedReadOnlySql(`PRAGMA table_info("catalog_episode")`), true);
  assert.equal(isExplicitlyAllowedReadOnlySql(`PRAGMA index_list("episode_sources")`), true);
  assert.equal(
    isExplicitlyAllowedReadOnlySql(`WITH x AS (SELECT 1 AS n) SELECT n FROM x`),
    true,
  );
  assert.equal(
    isExplicitlyAllowedReadOnlySql(`SELECT 'DELETE FROM fake; -- ok' AS label FROM "catalog_anime"`),
    true,
  );

  // Structural guard blocks tricky write/DDL/multi-statement payloads
  const blockedPayloads = [
    `INSERT INTO catalog_anime VALUES (1)`,
    `UPDATE catalog_anime SET title='x'`,
    `DELETE FROM catalog_anime`,
    `DROP TABLE catalog_anime`,
    `ALTER TABLE catalog_anime ADD COLUMN x TEXT`,
    `REPLACE INTO catalog_anime VALUES (1)`,
    `WITH x AS (SELECT 1) DELETE FROM catalog_anime`,
    `WITH x AS (SELECT 1) INSERT INTO catalog_anime VALUES (1)`,
    `SELECT 1; DELETE FROM catalog_anime`,
    `ATTACH DATABASE ':memory:' AS other`,
    `PRAGMA writable_schema = ON`,
    `VACUUM`,
    `BEGIN IMMEDIATE`,
    `/* comment */ DELETE FROM catalog_anime`,
  ];
  for (const sql of blockedPayloads) {
    assert.equal(isExplicitlyAllowedReadOnlySql(sql), false, `Should block: ${sql}`);
    assert.throws(() => assertMutationAllowed(true, sql), DryRunMutationBlockedError);
  }

  const realDb = await createHikariCatalogDb();
  const readOnlyProxy = createReadOnlyClientProxy(realDb);

  // Read works
  const okRes = await readOnlyProxy.execute(`SELECT COUNT(*) AS c FROM "catalog_anime"`);
  assert.equal(Number(okRes.rows[0]?.c), 0);

  // Structural write ports throw unconditionally
  assert.throws(
    () => readOnlyProxy.execute(`WITH x AS (SELECT 1) DELETE FROM catalog_anime`),
    DryRunMutationBlockedError,
  );
  assert.throws(
    () => readOnlyProxy.execute(`SELECT 1; DELETE FROM catalog_anime`),
    DryRunMutationBlockedError,
  );
  assert.throws(
    () => readOnlyProxy.batch([`SELECT 1`], "write"),
    DryRunMutationBlockedError,
  );
  assert.throws(
    () => readOnlyProxy.transaction("write"),
    DryRunMutationBlockedError,
  );
  assert.throws(
    () => readOnlyProxy.executeMultiple(`SELECT 1; SELECT 2`),
    DryRunMutationBlockedError,
  );

  realDb.close();
});

test("Correction 6: hikari-public-read rebuild & validation is mandatory on real import without rebuildPublicRead flag", async () => {
  const catalog = await createHikariCatalogDb();
  const entities = await createHikariEntitiesDb();
  const episodes = await createHikariEpisodesDb();
  const publicRead = await createHikariPublicReadDb();
  resetTursoCatalogReadinessCacheForTests();

  const { mockFetch } = createMockKitsuFetch();
  const kitsuClient = new KitsuApiClient({ fetchImpl: mockFetch, minDelayMs: 0 });

  // Omitting publicRead on real execution MUST throw before any write
  await assert.rejects(
    () =>
      runKitsuFourDbImportWithVerifiedTestBackup({
        dryRun: false,
        confirm: true,
        kitsuClient,
        dbClients: { catalog, entities, episodes },
      }),
    /hikari-public-read/,
  );

  // Real execution WITHOUT rebuildPublicRead flag MUST automatically rebuild & validate Public Read
  const report = await runKitsuFourDbImportWithVerifiedTestBackup({
    dryRun: false,
    confirm: true,
    kitsuClient,
    dbClients: { catalog, entities, episodes, publicRead },
  });
  assert.equal(report.publicReadReconciled, true);
  assert.equal(report.publicReadConsistent, true);
  assert.deepEqual(report.publicReadConsistencyIssues, []);

  const prCount = await publicRead.execute(
    `SELECT COUNT(*) AS c FROM "public_anime_projection"`,
  );
  assert.equal(Number(prCount.rows[0]?.c), 2);

  await Promise.all([catalog.close(), entities.close(), episodes.close(), publicRead.close()]);
});

test("Audit 7a92e499 #1: ambiguous_target blocks old episode ID fallback, prevents source recreation, blocks import, and preserves valid episodes", async () => {
  const catalog = await createHikariCatalogDb();
  const entities = await createHikariEntitiesDb();
  const episodes = await createHikariEpisodesDb();
  const publicRead = await createHikariPublicReadDb();
  resetTursoCatalogReadinessCacheForTests();

  // Seed valid anime kitsu-999-a so old-ambig-ep-1 STILL EXISTS with valid anime in hikari-catalog
  // (directEpValid === true!) while kitsuId=999 resolves ambiguously to kitsu-999-a + kitsu-999-b.
  await catalog.execute(
    `INSERT INTO "catalog_anime" ("id", "title", "kitsuId", "genres") VALUES ('kitsu-999-a', 'Ambig Anime A', 999, '[]')`,
  );
  await episodes.execute(
    `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "videoUrl", "published")
     VALUES ('old-ambig-ep-1', 'kitsu-999-a', 1, 1, 'Old Ambig Ep', 'https://hikari.cdn/ambig.m3u8', 1)`,
  );
  await episodes.execute(
    `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "published")
     VALUES ('ep-999-b', 'kitsu-999-b', 1, 1, 'Dup Ambig Ep', 1)`,
  );

  // Also seed a valid episode with NO pending issue to prove valid reassociation still works
  await catalog.execute(
    `INSERT INTO "catalog_anime" ("id", "title", "kitsuId", "genres") VALUES ('kitsu-500', 'Valid Anime', 500, '[]')`,
  );
  await episodes.execute(
    `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "videoUrl", "published")
     VALUES ('kitsu-ep-500-1', 'kitsu-500', 1, 1, 'Valid Ep 1', 'https://hikari.cdn/valid-500.m3u8', 1)`,
  );

  // Existing source on the ambiguous episode (must remain untouched & flagged pending, NOT maintained)
  await episodes.execute(
    `INSERT INTO "episode_sources" ("id", "episode_id", "provider", "lang", "url_path", "status")
     VALUES ('src-ambig-existing', 'old-ambig-ep-1', 'hikari', 'sub', '/ambig-existing.m3u8', 'active')`,
  );

  const snapshot = {
    capturedAt: new Date().toISOString(),
    episodes: [
      {
        id: "old-ambig-ep-1",
        animeId: "kitsu-999-a",
        seasonNumber: 1,
        number: 1,
        title: "Old Ambig Ep",
        videoUrl: "https://hikari.cdn/ambig.m3u8",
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
        kitsuId: 999,
        malId: null,
        anilistId: null,
      },
      {
        id: "kitsu-ep-500-1",
        animeId: "kitsu-500",
        seasonNumber: 1,
        number: 1,
        title: "Valid Ep 1",
        videoUrl: "https://hikari.cdn/valid-500.m3u8",
        videoUrl2: null,
        videoUrl3: null,
        videoUrl4: null,
        videoUrl5: null,
        audio: "dub",
        opening_start_seconds: null,
        opening_end_seconds: null,
        badge_lancamento: 0,
        badge_novo: 0,
        badge_final: 0,
        published: 1,
        publishedAt: null,
        kitsuId: 500,
        malId: null,
        anilistId: null,
      },
    ],
    sources: [
      {
        id: "src-ambig-deleted",
        episode_id: "old-ambig-ep-1",
        provider: "hikari",
        external_id: "ext-ambig-del",
        lang: "sub",
        quality: "1080p",
        priority: 1,
        status: "active",
        url_path: "/ambig-deleted.m3u8",
        page_url: null,
        direct_url: null,
      },
      {
        id: "src-ambig-existing",
        episode_id: "old-ambig-ep-1",
        provider: "hikari",
        external_id: "ext-ambig-cur",
        lang: "sub",
        quality: "720p",
        priority: 2,
        status: "active",
        url_path: "/ambig-existing.m3u8",
        page_url: null,
        direct_url: null,
      },
      {
        id: "src-valid-500",
        episode_id: "kitsu-ep-500-1",
        provider: "hikari",
        external_id: "ext-valid-500",
        lang: "dub",
        quality: "1080p",
        priority: 1,
        status: "active",
        url_path: "/valid-500.m3u8",
        page_url: null,
        direct_url: null,
      },
    ],
    totalPlayableUrls: 2,
  };

  // Wrapper simulating duplicate catalog row for kitsuId=999 while forwarding all other queries to real catalog DB
  const ambiguousCatalogProxy = new Proxy(catalog, {
    get(target, prop, receiver) {
      if (prop === "execute") {
        return async (stmt: string | { sql: string; args?: unknown[] }) => {
          const sql = typeof stmt === "string" ? stmt : stmt.sql;
          const res = await target.execute(stmt as Parameters<Client["execute"]>[0]);
          if (sql.trim() === 'SELECT "id", "kitsuId" FROM "catalog_anime"') {
            return {
              ...res,
              rows: [
                ...res.rows,
                { id: "kitsu-999-b", kitsuId: 999 } as unknown as (typeof res.rows)[number],
              ],
            };
          }
          return res;
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  // 1 & 2: Direct reassociation must NOT fall back to old-ambig-ep-1 despite directEpValid === true,
  // must NOT recreate src-ambig-deleted, must NOT mark src-ambig-existing maintained,
  // while still recreating src-valid-500 for the valid episode with no pending issue (test #4).
  const reReport = await reassociatePlaybackSnapshot(snapshot, {
    episodesClient: episodes,
    catalogClient: ambiguousCatalogProxy,
    dryRun: false,
  });

  assert.equal(reReport.ok, false);
  assert.equal(reReport.sourcesSkippedUnresolved, 1);
  assert.equal(reReport.sourcesRecreated, 1); // ONLY src-valid-500
  assert.equal(reReport.sourcesMaintained, 0); // src-ambig-existing MUST stay pending
  assert.ok(
    reReport.ambiguousMatches.some(
      (p) => p.kind === "episode_playback" && p.id === "old-ambig-ep-1",
    ),
  );
  assert.ok(
    reReport.pendingReassociation.some(
      (p) =>
        p.kind === "episode_source" &&
        p.id === "src-ambig-deleted" &&
        p.reason === "ambiguous_target",
    ),
  );
  assert.ok(
    reReport.pendingReassociation.some(
      (p) =>
        p.kind === "episode_source" &&
        p.id === "src-ambig-existing" &&
        p.reason === "ambiguous_target",
    ),
  );

  // Deleted ambiguous source MUST NOT be recreated at old-ambig-ep-1
  const deletedSrcCount = await episodes.execute(
    `SELECT COUNT(*) AS c FROM "episode_sources" WHERE "id" = 'src-ambig-deleted'`,
  );
  assert.equal(Number(deletedSrcCount.rows[0]?.c), 0);

  // Existing ambiguous source MUST stay preserved intact (never discarded/moved)
  const existingSrcRow = await episodes.execute(
    `SELECT "episode_id", "url_path" FROM "episode_sources" WHERE "id" = 'src-ambig-existing'`,
  );
  assert.equal(existingSrcRow.rows.length, 1);
  assert.equal(existingSrcRow.rows[0]?.episode_id, "old-ambig-ep-1");
  assert.equal(existingSrcRow.rows[0]?.url_path, "/ambig-existing.m3u8");

  // Valid source without pending issue MUST be recreated normally (test #4)
  const validSrcRow = await episodes.execute(
    `SELECT "episode_id", "url_path" FROM "episode_sources" WHERE "id" = 'src-valid-500'`,
  );
  assert.equal(validSrcRow.rows.length, 1);
  assert.equal(validSrcRow.rows[0]?.episode_id, "kitsu-ep-500-1");
  assert.equal(validSrcRow.rows[0]?.url_path, "/valid-500.m3u8");

  // Also test isolated valid-only snapshot returns ok: true
  const validOnlyReport = await reassociatePlaybackSnapshot(
    {
      capturedAt: snapshot.capturedAt,
      episodes: [snapshot.episodes[1]!],
      sources: [snapshot.sources[2]!],
      totalPlayableUrls: 1,
    },
    {
      episodesClient: episodes,
      catalogClient: ambiguousCatalogProxy,
      dryRun: false,
    },
  );
  assert.equal(validOnlyReport.ok, true);
  assert.equal(validOnlyReport.sourcesMaintained, 1);
  assert.equal(validOnlyReport.pendingReassociation.length, 0);

  // 3: Full import stays blocked (DRY_RUN + EXECUTE throw PlaybackReassociationPendingError, Public Read untouched)
  const { mockFetch } = createMockKitsuFetch();
  const kitsuClient = new KitsuApiClient({ fetchImpl: mockFetch, minDelayMs: 0 });

  const dryBlocked = await runKitsuFourDbImportWithVerifiedTestBackup({
    dryRun: true,
    kitsuClient,
    dbClients: { catalog: ambiguousCatalogProxy, entities, episodes, publicRead },
    playbackSnapshot: snapshot,
  });
  assert.equal(dryBlocked.ok, false);
  assert.equal(dryBlocked.completed, false);
  assert.ok(dryBlocked.blockingIssues.some((b) => b.startsWith("ambiguous_matches:")));
  assert.ok(dryBlocked.blockingIssues.some((b) => b.startsWith("skipped_unresolved_sources:")));
  assert.equal(dryBlocked.publicReadReconciled, false);

  let checkpointCompleted = true;
  await assert.rejects(
    () =>
      runKitsuFourDbImportWithVerifiedTestBackup({
        dryRun: false,
        confirm: true,
        kitsuClient,
        dbClients: { catalog: ambiguousCatalogProxy, entities, episodes, publicRead },
        playbackSnapshot: snapshot,
        onCheckpoint: (cp) => {
          checkpointCompleted = cp.completed;
        },
      }),
    (err: unknown) => {
      assert.ok(err instanceof PlaybackReassociationPendingError);
      assert.equal(err.report.ok, false);
      assert.equal(err.report.completed, false);
      assert.equal(err.report.publicReadReconciled, false);
      assert.ok(err.blockingIssues.includes("reassociation_not_ok"));
      assert.ok(err.blockingIssues.some((b) => b.startsWith("ambiguous_matches:")));
      return true;
    },
  );
  assert.equal(checkpointCompleted, false);

  // Public Read remains untouched
  const prCount = await publicRead.execute(
    `SELECT COUNT(*) AS c FROM "public_anime_projection"`,
  );
  assert.equal(Number(prCount.rows[0]?.c), 0);

  // Deleted ambiguous source still absent after blocked EXECUTE
  const deletedAfterExec = await episodes.execute(
    `SELECT COUNT(*) AS c FROM "episode_sources" WHERE "id" = 'src-ambig-deleted'`,
  );
  assert.equal(Number(deletedAfterExec.rows[0]?.c), 0);

  await Promise.all([catalog.close(), entities.close(), episodes.close(), publicRead.close()]);
});

test("Audit 7a92e499 #2: getPersonWorks checks runtime before sharing legacy_external in-flight and fails closed on RPC error", async () => {
  const prevFetch = globalThis.fetch;
  let fetchCalled = 0;
  globalThis.fetch = (async () => {
    fetchCalled += 1;
    throw new Error("External HTTP forbidden");
  }) as typeof fetch;

  try {
    clearEntityWorksCachesForTests();

    // Seed an active legacy_external in-flight promise BEFORE calling getPersonWorks
    let resolveLegacy!: (value: {
      kind: "dublador";
      name: string;
      dubladorWorks: Array<{
        id: string;
        anime: { id: string; title: string };
        character: { name: string };
      }>;
    }) => void;
    const legacyInFlightPromise = new Promise<{
      kind: "dublador";
      name: string;
      dubladorWorks: Array<{
        id: string;
        anime: { id: string; title: string };
        character: { name: string };
      }>;
    }>((resolve) => {
      resolveLegacy = resolve;
    });
    seedLegacyExternalInFlightForTests(
      "Koichi Yamadera",
      legacyInFlightPromise,
      "dublador",
    );

    let runtimeCheckCalls = 0;
    let localFetchCalls = 0;
    setEntityWorksBridgeForTests({
      fetchEntitiesRuntimeConfigured: async () => {
        runtimeCheckCalls += 1;
        return { configured: true };
      },
      fetchStudioWorksFromDb: async () => ({ configured: true, data: null }),
      fetchPersonWorksFromDb: async () => {
        localFetchCalls += 1;
        return {
          configured: true,
          data: {
            kind: "dublador",
            name: "Koichi Yamadera",
            dubladorWorks: [
              {
                id: "local-va-1",
                anime: { id: "kitsu-1", title: "Local Bebop" },
                character: { name: "Spike Spiegel" },
              },
            ],
          },
        };
      },
    });

    // Test #5a: Even with unresolved legacy_external in-flight promise, getPersonWorks MUST check
    // runtime FIRST, ignore the legacy in-flight, and return local_4db immediately (no deadlock!).
    const [res1, res2] = await Promise.all([
      getPersonWorks("Koichi Yamadera", null, "dublador"),
      getPersonWorks("Koichi Yamadera", null, "dublador"),
    ]);
    assert.equal(runtimeCheckCalls, 2);
    assert.equal(localFetchCalls, 1); // Safe local deduplication preserved!
    assert.equal(res1.dubladorWorks?.[0]?.anime.id, "kitsu-1");
    assert.equal(res2.dubladorWorks?.[0]?.anime.id, "kitsu-1");
    assert.equal(fetchCalled, 0);

    // Test #6: RPC failure on fetchEntitiesRuntimeConfigured() MUST fail closed (controlled error,
    // zero external fetch, MUST NOT await/share legacy_external in-flight promise).
    clearEntityWorksCachesForTests();
    seedLegacyExternalInFlightForTests(
      "Shinichiro Watanabe",
      new Promise(() => {
        // Never resolves — if getPersonWorks shared this promise, the test would hang.
      }),
      "staff",
    );
    seedLegacyExternalCacheForTests(
      "person",
      "Shinichiro Watanabe",
      {
        kind: "staff",
        name: "Shinichiro Watanabe",
        staffWorks: [
          {
            id: "stale-staff-1",
            roleLabel: "Director",
            anime: { id: "legacy-mal-1", title: "Stale External" },
          },
        ],
      },
      "staff",
    );
    setEntityWorksBridgeForTests({
      fetchEntitiesRuntimeConfigured: async () => {
        throw new Error("RPC runtime check down");
      },
      fetchStudioWorksFromDb: async () => {
        throw new Error("Should not be called");
      },
      fetchPersonWorksFromDb: async () => {
        throw new Error("Should not be called");
      },
    });

    const rpcErrRes = await getPersonWorks("Shinichiro Watanabe", null, "staff");
    assert.ok(rpcErrRes.error);
    assert.deepEqual(rpcErrRes.staffWorks, []);
    assert.equal(fetchCalled, 0);

    // Test #5b: Only when configured: false is explicitly confirmed may legacy_external in-flight be shared.
    setEntityWorksBridgeForTests({
      fetchEntitiesRuntimeConfigured: async () => ({ configured: false }),
      fetchStudioWorksFromDb: async () => ({ configured: false, data: null }),
      fetchPersonWorksFromDb: async () => ({ configured: false, data: null }),
    });
    clearEntityWorksCachesForTests();
    seedLegacyExternalInFlightForTests(
      "Koichi Yamadera",
      legacyInFlightPromise,
      "dublador",
    );
    const sharedLegacyPromise = getPersonWorks("Koichi Yamadera", null, "dublador");
    resolveLegacy({
      kind: "dublador",
      name: "Koichi Yamadera",
      dubladorWorks: [
        {
          id: "legacy-shared-1",
          anime: { id: "legacy-mal-9", title: "Shared Legacy" },
          character: { name: "Spike" },
        },
      ],
    });
    const sharedLegacyResult = await sharedLegacyPromise;
    assert.equal(sharedLegacyResult.dubladorWorks?.[0]?.id, "legacy-shared-1");
    assert.equal(fetchCalled, 0);
  } finally {
    setEntityWorksBridgeForTests(null);
    clearEntityWorksCachesForTests();
    globalThis.fetch = prevFetch;
  }
});

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createClient, type Client } from "@libsql/client/node";
import {
  createAndVerifyFourDbBackups,
  sha256String,
  verifyManifestAndRestoreEvidenceFiles,
} from "@/lib/kitsu-import/backup-restore.server";
import { validateFourDbConsistency } from "@/lib/kitsu-import/consistency.server";
import {
  ImportIncompleteError,
  PartialImportBlockedError,
  runKitsuFourDbImport,
} from "@/lib/kitsu-import/importer.server";
import { KitsuApiClient } from "@/lib/kitsu-import/kitsu-client.server";
import {
  BackupRequiredError,
  replaceFourDbContent,
  validateFourDbBackupManifest,
  type FourDbBackupManifest,
  type FourDbClients,
} from "@/lib/kitsu-import/replace-content.server";
import { ensureTursoEntitiesSchema } from "@/lib/turso-entities-schema.server";
import { TURSO_CATALOG_PRIMARY_MIGRATIONS } from "@/lib/turso-schema.server";

const TEST_TURSO_TARGET_HOSTNAMES = {
  "hikari-catalog": "hikari-catalog-principal-test.turso.io",
  "hikari-entities": "hikari-entities-test.turso.io",
  "hikari-episodes": "hikari-episodes-test.turso.io",
  "hikari-public-read": "hikari-public-read-test.turso.io",
} as const;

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
    `CREATE INDEX "public_episode_projection_recent_idx" ON "public_episode_projection" ("published", "publishedAt" DESC, "episode_id")`.replace(
      "publishedAt",
      "published_at",
    ),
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

async function createSeededFourDbs(): Promise<FourDbClients> {
  const catalog = await createHikariCatalogDb();
  const entities = await createHikariEntitiesDb();
  const episodes = await createHikariEpisodesDb();
  const publicRead = await createHikariPublicReadDb();

  // Seed hikari-catalog including quotes, newline, UTF-8 Japanese title, and a legacy entity row
  await catalog.execute({
    sql: `INSERT INTO "catalog_anime" (
      "id", "title", "kitsuId", "malId", "titleRomaji", "titleEnglish", "titleNative",
      "synopsis", "format", "status", "year", "season", "genres", "title_norm", "search_blob"
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      "kitsu-1",
      "Cowboy Bebop's Legacy",
      1,
      1,
      "Cowboy Bebop",
      "Cowboy Bebop",
      "カウボーイビバップ",
      "Line 1\nLine '2' — test!",
      "TV",
      "FINISHED",
      1998,
      "SPRING",
      '["Action","Sci-Fi"]',
      "cowboy bebops legacy",
      "cowboy bebop カウボーイビバップ",
    ],
  });
  await catalog.execute({
    sql: `INSERT INTO "anime_alias" ("anime_id", "alias", "alias_norm") VALUES (?, ?, ?)`,
    args: ["kitsu-1", "Bebop", "bebop"],
  });
  await catalog.execute({
    sql: `INSERT INTO "catalog_anime_id_alias" ("old_id", "current_id", "kitsu_id") VALUES (?, ?, ?)`,
    args: ["1", "kitsu-1", 1],
  });
  // Legacy duplicate entity row in hikari-catalog (table preserved, row flagged by consistency audit)
  await catalog.execute(`
    CREATE TABLE IF NOT EXISTS "catalog_character" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "name" TEXT NOT NULL
    )
  `);
  await catalog.execute({
    sql: `INSERT INTO "catalog_character" ("id", "name") VALUES (?, ?)`,
    args: ["legacy-char-1", "Legacy Spike"],
  });

  // Seed hikari-entities
  await entities.execute({
    sql: `INSERT INTO "catalog_character" ("id", "name") VALUES (?, ?)`,
    args: ["kitsu-char-1", "Spike Spiegel"],
  });
  await entities.execute({
    sql: `INSERT INTO "catalog_person" ("id", "name") VALUES (?, ?)`,
    args: ["kitsu-person-1", "Koichi Yamadera"],
  });
  await entities.execute({
    sql: `INSERT INTO "catalog_studio" ("id", "name") VALUES (?, ?)`,
    args: ["kitsu-studio-1", "Sunrise"],
  });
  await entities.execute({
    sql: `INSERT INTO "catalog_company" ("id", "name") VALUES (?, ?)`,
    args: ["kitsu-company-1", "Bandai"],
  });
  await entities.execute({
    sql: `INSERT INTO "anime_character" ("animeId", "characterId", "role") VALUES (?, ?, ?)`,
    args: ["kitsu-1", "kitsu-char-1", "main"],
  });
  await entities.execute({
    sql: `INSERT INTO "character_voice_actor" ("animeId", "characterId", "personId", "language") VALUES (?, ?, ?, ?)`,
    args: ["kitsu-1", "kitsu-char-1", "kitsu-person-1", "Japanese"],
  });
  await entities.execute({
    sql: `INSERT INTO "anime_studio" ("animeId", "studioId", "isMain") VALUES (?, ?, ?)`,
    args: ["kitsu-1", "kitsu-studio-1", 1],
  });
  await entities.execute({
    sql: `INSERT INTO "anime_company" ("animeId", "companyId", "role") VALUES (?, ?, ?)`,
    args: ["kitsu-1", "kitsu-company-1", "producer"],
  });
  await entities.execute({
    sql: `INSERT INTO "anime_staff" ("animeId", "personId", "role") VALUES (?, ?, ?)`,
    args: ["kitsu-1", "kitsu-person-1", "Voice Director"],
  });

  // Seed hikari-episodes incl. episode_sources and turso_sync_state
  await episodes.execute({
    sql: `INSERT INTO "catalog_season" ("animeId", "number", "title", "position") VALUES (?, ?, ?, ?)`,
    args: ["kitsu-1", 1, "Temporada 1", 0],
  });
  await episodes.execute({
    sql: `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "audio", "videoUrl") VALUES (?, ?, ?, ?, ?, ?, ?)`,
    args: ["kitsu-ep-1-1", "kitsu-1", 1, 1, "Asteroid Blues", "dub", "https://example.invalid/stream.m3u8"],
  });
  await episodes.execute({
    sql: `INSERT INTO "episode_sources" ("id", "episode_id", "provider", "url_path") VALUES (?, ?, ?, ?)`,
    args: ["src-1", "kitsu-ep-1-1", "hikari", "/video/1"],
  });
  await episodes.execute({
    sql: `INSERT INTO "turso_sync_state" ("entity", "status") VALUES (?, ?)`,
    args: ["episodes", "idle"],
  });

  // Seed hikari-public-read
  await publicRead.execute({
    sql: `INSERT INTO "public_anime_projection" ("anime_id", "title", "published_episode_count") VALUES (?, ?, ?)`,
    args: ["kitsu-1", "Cowboy Bebop's Legacy", 1],
  });
  await publicRead.execute({
    sql: `INSERT INTO "public_episode_projection" ("episode_id", "anime_id", "season_number", "episode_number", "title", "source_count", "has_playable_source") VALUES (?, ?, ?, ?, ?, ?, ?)`,
    args: ["kitsu-ep-1-1", "kitsu-1", 1, 1, "Asteroid Blues", 1, 1],
  });
  await publicRead.execute({
    sql: `INSERT INTO "public_anime_alias_projection" ("old_id", "current_id", "kitsu_id") VALUES (?, ?, ?)`,
    args: ["1", "kitsu-1", 1],
  });

  return { catalog, entities, episodes, publicRead };
}

function createMockSingleAnimeKitsuFetch(options?: {
  animeId?: string;
  title?: string;
  failEntities?: boolean;
}) {
  const id = options?.animeId ?? "1";
  const title = options?.title ?? "Cowboy Bebop";
  return (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(url);
    const p = parsed.pathname;

    if (p === "/api/edge/anime") {
      return Response.json({
        data: [
          {
            id,
            type: "anime",
            attributes: {
              canonicalTitle: title,
              titles: { en_jp: title, en: title, ja_jp: "カウボーイビバップ" },
              abbreviatedTitles: ["CB"],
              synopsis: "Space bounty hunters.",
              subtype: "TV",
              status: "finished",
              episodeCount: 1,
              startDate: "1998-04-03",
              averageRating: "82.5",
              userCount: 50000,
              posterImage: { large: "https://media.kitsu.app/poster.jpg" },
              coverImage: { large: "https://media.kitsu.app/cover.jpg" },
            },
            relationships: {
              mappings: { data: [{ type: "mappings", id: `map-${id}` }] },
              genres: { data: [{ type: "genres", id: "g-1" }] },
              categories: { data: [] },
            },
          },
        ],
        included: [
          {
            id: `map-${id}`,
            type: "mappings",
            attributes: { externalSite: "myanimelist/anime", externalId: id },
          },
          { id: "g-1", type: "genres", attributes: { name: "Action" } },
        ],
        links: { next: null },
      });
    }

    if (p === `/api/edge/anime/${id}/characters`) {
      if (options?.failEntities) {
        return new Response("Server Error", { status: 500 });
      }
      return Response.json({
        data: [
          {
            id: `ac-${id}`,
            type: "animeCharacters",
            attributes: { role: "main" },
            relationships: {
              character: { data: { type: "characters", id: `char-${id}` } },
              voices: { data: [] },
            },
          },
        ],
        included: [
          {
            id: `char-${id}`,
            type: "characters",
            attributes: { canonicalName: "Spike Spiegel" },
          },
        ],
        links: { next: null },
      });
    }

    if (p === `/api/edge/anime/${id}/staff`) {
      return Response.json({ data: [], included: [], links: { next: null } });
    }

    if (p === `/api/edge/anime/${id}/productions`) {
      return Response.json({ data: [], included: [], links: { next: null } });
    }

    if (p === `/api/edge/anime/${id}/episodes`) {
      return Response.json({
        data: [
          {
            id: `ep-${id}-1`,
            type: "episodes",
            attributes: {
              number: 1,
              canonicalTitle: "Asteroid Blues",
              synopsis: "First episode.",
              length: 24,
              airdate: "1998-04-03",
            },
          },
        ],
        links: { next: null },
      });
    }

    return new Response("Not Found", { status: 404 });
  }) as typeof fetch;
}

async function countTable(client: Client, table: string): Promise<number> {
  const res = await client.execute(`SELECT COUNT(*) AS cnt FROM "${table}"`);
  return Number((res.rows[0] as Record<string, unknown> | undefined)?.cnt ?? 0);
}

test("backup-restore: exports real dumps, restores in isolation, and rejects tampered/invented evidence", async () => {
  const clients = await createSeededFourDbs();
  const dir = mkdtempSync(join(tmpdir(), "hikari-backup-test-"));
  try {
    const result = await createAndVerifyFourDbBackups(clients, {
      outputDir: dir,
      batchId: "test-batch",
      targetHostnames: TEST_TURSO_TARGET_HOSTNAMES,
    });

    assert.equal(result.ok, true, `Backup failed: ${result.errors.join("; ")}`);
    assert.ok(result.manifestPath);
    assert.ok(result.manifest);
    assert.equal(result.evidences.length, 4);

    const catEvidence = result.evidences.find((e) => e.db === "hikari-catalog");
    assert.ok(catEvidence);
    assert.equal(catEvidence.fts5Integrity.checked, true);
    assert.equal(catEvidence.fts5Integrity.ok, true);
    assert.equal(catEvidence.fts5Integrity.rowCount, 1);
    assert.equal(catEvidence.migrationsPresent, true);
    assert.equal(catEvidence.rowCountsMatch, true);
    assert.equal(catEvidence.restoredRowCounts.catalog_anime, 1);
    assert.equal(catEvidence.restoredRowCounts.catalog_character, 1);

    const epEvidence = result.evidences.find((e) => e.db === "hikari-episodes");
    assert.ok(epEvidence);
    assert.equal(epEvidence.restoredRowCounts.episode_sources, 1);

    // Real manifest + 8 files pass strict verification
    const validCheck = await verifyManifestAndRestoreEvidenceFiles(
      result.manifestPath,
      validateFourDbBackupManifest,
    );
    assert.equal(validCheck.verification.valid, true, validCheck.verification.errors.join("; "));
    assert.equal(validCheck.verification.verifiedDbs.length, 4);

    // Tamper 1: fake SHA-256 in manifest
    const fakeShaManifestPath = join(dir, "fake-sha-manifest.json");
    const fakeShaManifest = structuredClone(result.manifest) as FourDbBackupManifest;
    fakeShaManifest.entries[0]!.checksum = "0".repeat(64);
    writeFileSync(fakeShaManifestPath, JSON.stringify(fakeShaManifest, null, 2));
    const fakeShaCheck = await verifyManifestAndRestoreEvidenceFiles(
      fakeShaManifestPath,
      validateFourDbBackupManifest,
    );
    assert.equal(fakeShaCheck.verification.valid, false);
    assert.match(fakeShaCheck.verification.errors.join(" "), /SHA-256 divergente/);

    // Tamper 2: modify evidence JSON content and even update manifest checksum to match forged JSON
    const forgedEvidencePath = join(dir, fakeShaManifest.entries[0]!.restoreEvidenceLocation);
    const originalEvidenceText = readFileSync(forgedEvidencePath, "utf8");
    const forgedEvidence = JSON.parse(originalEvidenceText) as Record<string, unknown>;
    forgedEvidence.integrityVerified = false;
    const forgedEvidenceText = JSON.stringify(forgedEvidence, null, 2);
    writeFileSync(forgedEvidencePath, forgedEvidenceText);

    const forgedManifest = structuredClone(result.manifest) as FourDbBackupManifest;
    forgedManifest.entries[0]!.restoreEvidenceChecksum = sha256String(forgedEvidenceText);
    const forgedManifestPath = join(dir, "forged-evidence-manifest.json");
    writeFileSync(forgedManifestPath, JSON.stringify(forgedManifest, null, 2));
    const forgedCheck = await verifyManifestAndRestoreEvidenceFiles(
      forgedManifestPath,
      validateFourDbBackupManifest,
    );
    assert.equal(forgedCheck.verification.valid, false);
    assert.match(forgedCheck.verification.errors.join(" "), /integrityVerified/);

    // Restore original evidence, then tamper rowCounts inside evidence
    forgedEvidence.integrityVerified = true;
    forgedEvidence.restoredRowCounts = {
      ...(forgedEvidence.restoredRowCounts as Record<string, number>),
      catalog_anime: 999,
    };
    const forgedCountsText = JSON.stringify(forgedEvidence, null, 2);
    writeFileSync(forgedEvidencePath, forgedCountsText);
    forgedManifest.entries[0]!.restoreEvidenceChecksum = sha256String(forgedCountsText);
    writeFileSync(forgedManifestPath, JSON.stringify(forgedManifest, null, 2));
    const forgedCountsCheck = await verifyManifestAndRestoreEvidenceFiles(
      forgedManifestPath,
      validateFourDbBackupManifest,
    );
    assert.equal(forgedCountsCheck.verification.valid, false);
    assert.match(forgedCountsCheck.verification.errors.join(" "), /rowCounts/);

    // Tamper fts5Integrity.ok = false
    forgedEvidence.restoredRowCounts = catEvidence.restoredRowCounts;
    forgedEvidence.fts5Integrity = { checked: true, ok: false, tablePresent: true, rowCount: 0 };
    const forgedFtsText = JSON.stringify(forgedEvidence, null, 2);
    writeFileSync(forgedEvidencePath, forgedFtsText);
    forgedManifest.entries[0]!.restoreEvidenceChecksum = sha256String(forgedFtsText);
    writeFileSync(forgedManifestPath, JSON.stringify(forgedManifest, null, 2));
    const forgedFtsCheck = await verifyManifestAndRestoreEvidenceFiles(
      forgedManifestPath,
      validateFourDbBackupManifest,
    );
    assert.equal(forgedFtsCheck.verification.valid, false);
    assert.match(forgedFtsCheck.verification.errors.join(" "), /FTS5/);

    // Restore valid evidence and tamper dump bytes
    writeFileSync(forgedEvidencePath, originalEvidenceText);
    const dumpPath = join(dir, result.manifest.entries[0]!.location);
    writeFileSync(dumpPath, `${readFileSync(dumpPath, "utf8")}\n-- tampered\n`);
    const tamperedDumpCheck = await verifyManifestAndRestoreEvidenceFiles(
      result.manifestPath,
      validateFourDbBackupManifest,
    );
    assert.equal(tamperedDumpCheck.verification.valid, false);
    assert.match(tamperedDumpCheck.verification.errors.join(" "), /SHA-256 divergente/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    clients.catalog.close();
    clients.entities.close();
    clients.episodes.close();
    clients.publicRead.close();
  }
});

test("replaceFourDbContent full_content_replacement: DRY-RUN read-only, blocks partial/unbacked EXECUTE, wipes all 4 DBs while preserving structures", async () => {
  const clients = await createSeededFourDbs();
  const dir = mkdtempSync(join(tmpdir(), "hikari-replace-test-"));
  try {
    const migrationsBefore = {
      catalog: await countTable(clients.catalog, "_turso_migrations"),
      entities: await countTable(clients.entities, "_turso_migrations"),
      episodes: await countTable(clients.episodes, "_turso_migrations"),
      publicRead: await countTable(clients.publicRead, "_turso_migrations"),
    };

    // DRY-RUN counts everything (incl. episode_sources and legacy catalog_character) with zero deletions
    const dryReport = await replaceFourDbContent(clients, {
      strategy: "full_content_replacement",
      dryRun: true,
    });
    assert.equal(dryReport.mode, "DRY_RUN");
    assert.equal(dryReport.strategy, "full_content_replacement");
    assert.equal(dryReport.totalRowsDeleted, 0);
    assert.ok(dryReport.totalRowsBefore > 0);
    assert.equal(await countTable(clients.episodes, "episode_sources"), 1);
    assert.equal(await countTable(clients.catalog, "catalog_character"), 1);

    // Blocks EXECUTE without backup manifest
    await assert.rejects(
      () =>
        replaceFourDbContent(clients, {
          strategy: "full_content_replacement",
          dryRun: false,
          confirm: true,
          targetConfirm: "FOUR_DBS",
        }),
      BackupRequiredError,
    );

    const backup = await createAndVerifyFourDbBackups(clients, {
      outputDir: dir,
      batchId: "replace-backup",
      targetHostnames: TEST_TURSO_TARGET_HOSTNAMES,
    });
    assert.equal(backup.ok, true);
    assert.ok(backup.manifest);

    // Blocks partial wipe via `only`
    await assert.rejects(
      () =>
        replaceFourDbContent(clients, {
          strategy: "full_content_replacement",
          dryRun: false,
          confirm: true,
          targetConfirm: "FOUR_DBS",
          only: ["hikari-catalog"],
          backupManifest: backup.manifest,
          backupFilesVerified: true,
        }),
      /parcial|quatro bancos/i,
    );

    // Real EXECUTE clears all content rows across all 4 DBs (incl. episode_sources & legacy entities)
    const execReport = await replaceFourDbContent(clients, {
      strategy: "full_content_replacement",
      dryRun: false,
      confirm: true,
      targetConfirm: "FOUR_DBS",
      backupManifest: backup.manifest,
      backupFilesVerified: true,
    });

    assert.equal(execReport.mode, "EXECUTE");
    assert.equal(execReport.haltedOnError, false);
    assert.equal(execReport.crossDatabaseAtomicity, false);
    assert.equal(execReport.totalRowsAfter, execReport.totalRowsPreserved);
    assert.ok(execReport.totalRowsDeleted > 0);
    assert.equal(
      execReport.tables.filter((t) => !t.preserved).every((t) => t.rowsAfter === 0),
      true,
    );

    assert.equal(await countTable(clients.catalog, "catalog_anime"), 0);
    assert.equal(await countTable(clients.catalog, "anime_alias"), 0);
    assert.equal(await countTable(clients.catalog, "catalog_anime_id_alias"), 0);
    assert.equal(await countTable(clients.catalog, "catalog_character"), 0);
    assert.equal(await countTable(clients.catalog, "catalog_anime_fts"), 0);
    assert.equal(await countTable(clients.entities, "catalog_character"), 0);
    assert.equal(await countTable(clients.entities, "character_voice_actor"), 0);
    assert.equal(await countTable(clients.episodes, "catalog_season"), 0);
    assert.equal(await countTable(clients.episodes, "catalog_episode"), 0);
    assert.equal(await countTable(clients.episodes, "episode_sources"), 0);
    assert.equal(await countTable(clients.publicRead, "public_anime_projection"), 0);
    assert.equal(await countTable(clients.publicRead, "public_episode_projection"), 0);
    assert.equal(await countTable(clients.publicRead, "public_anime_alias_projection"), 0);

    // Preserved structures & metadata
    assert.equal(await countTable(clients.catalog, "_turso_migrations"), migrationsBefore.catalog);
    assert.equal(await countTable(clients.entities, "_turso_migrations"), migrationsBefore.entities);
    assert.equal(await countTable(clients.episodes, "_turso_migrations"), migrationsBefore.episodes);
    assert.equal(await countTable(clients.publicRead, "_turso_migrations"), migrationsBefore.publicRead);
    assert.equal(await countTable(clients.episodes, "turso_sync_state"), 1);

    assert.equal(execReport.structuresVerified?.["hikari-catalog"]?.fts5PreservedAndHealthy, true);
    assert.equal(execReport.structuresVerified?.["hikari-catalog"]?.triggersPreserved, true);
    assert.equal(execReport.structuresVerified?.["hikari-catalog"]?.indexesPreserved, true);
    assert.equal(execReport.structuresVerified?.["hikari-catalog"]?.migrationsPreserved, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    clients.catalog.close();
    clients.entities.close();
    clients.episodes.close();
    clients.publicRead.close();
  }
});

test("replaceFourDbContent full_content_replacement: rolls back failing DB and leaves hikari-public-read not_started", async () => {
  const clients = await createSeededFourDbs();
  const dir = mkdtempSync(join(tmpdir(), "hikari-rollback-test-"));
  try {
    const backup = await createAndVerifyFourDbBackups(clients, {
      outputDir: dir,
      batchId: "rollback-backup",
      targetHostnames: TEST_TURSO_TARGET_HOSTNAMES,
    });
    assert.ok(backup.manifest);

    const report = await replaceFourDbContent(clients, {
      strategy: "full_content_replacement",
      dryRun: false,
      confirm: true,
      targetConfirm: "FOUR_DBS",
      backupManifest: backup.manifest,
      backupFilesVerified: true,
      onBeforeDeleteTable: (db, table) => {
        if (db === "hikari-episodes" && table === "catalog_episode") {
          throw new Error("simulated_mid_tx_failure");
        }
      },
    });

    assert.equal(report.haltedOnError, true);
    const epReport = report.dbReports.find((r) => r.db === "hikari-episodes");
    const pubReport = report.dbReports.find((r) => r.db === "hikari-public-read");
    assert.equal(epReport?.status, "rolled_back");
    assert.equal(pubReport?.status, "not_started");

    // Failed DB rolled back completely; public-read untouched
    assert.equal(await countTable(clients.episodes, "episode_sources"), 1);
    assert.equal(await countTable(clients.episodes, "catalog_episode"), 1);
    assert.equal(await countTable(clients.publicRead, "public_anime_projection"), 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    clients.catalog.close();
    clients.entities.close();
    clients.episodes.close();
    clients.publicRead.close();
  }
});

test("runKitsuFourDbImport: blocks partial options and partial checkpoint resume in EXECUTE, marks partial DRY-RUN incomplete", async () => {
  const clients = await createSeededFourDbs();
  try {
    for (const partialOpts of [
      { skipEntities: true },
      { maxPages: 1 },
      { animeIds: [1] },
    ]) {
      await assert.rejects(
        () =>
          runKitsuFourDbImport({
            dryRun: false,
            confirm: true,
            dbClients: clients,
            kitsuClient: new KitsuApiClient({
              fetchImpl: createMockSingleAnimeKitsuFetch(),
              minDelayMs: 0,
              maxRetries: 0,
            }),
            ...partialOpts,
          }),
        PartialImportBlockedError,
      );
    }

    await assert.rejects(
      () =>
        runKitsuFourDbImport({
          dryRun: false,
          confirm: true,
          dbClients: clients,
          initialCheckpoint: {
            version: 1,
            startedAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            nextPageUrl: null,
            pagesCompleted: 1,
            processedAnimeIds: ["kitsu-1"],
            completed: false,
            partial: true,
          },
        }),
      PartialImportBlockedError,
    );

    const dryPartial = await runKitsuFourDbImport({
      dryRun: true,
      maxPages: 1,
      skipEntities: true,
      dbClients: clients,
      kitsuClient: new KitsuApiClient({
        fetchImpl: createMockSingleAnimeKitsuFetch(),
        minDelayMs: 0,
        maxRetries: 0,
      }),
    });
    assert.equal(dryPartial.mode, "DRY_RUN");
    assert.equal(dryPartial.isPartial, true);
    assert.equal(dryPartial.completed, false);
    assert.ok(dryPartial.blockingIssues.some((i) => i.startsWith("partial_run_cannot_be_completed:")));
  } finally {
    clients.catalog.close();
    clients.entities.close();
    clients.episodes.close();
    clients.publicRead.close();
  }
});

test("runKitsuFourDbImport: permite catálogo completo em EXECUTE com skipEpisodes sem consultar nem gravar episódios", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hikari-skip-episodes-test-"));
  const clients = {
    catalog: await createHikariCatalogDb(),
    entities: await createHikariEntitiesDb(),
    episodes: await createHikariEpisodesDb(),
    publicRead: await createHikariPublicReadDb(),
  };
  let episodeEndpointCalls = 0;
  const baseFetch = createMockSingleAnimeKitsuFetch();
  const fetchWithoutEpisodes = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (new URL(url).pathname.endsWith("/episodes")) episodeEndpointCalls += 1;
    return baseFetch(input, init);
  }) as typeof fetch;

  try {
    const backup = await createAndVerifyFourDbBackups(clients, {
      outputDir: dir,
      batchId: "skip-episodes-backup",
      targetHostnames: TEST_TURSO_TARGET_HOSTNAMES,
    });
    assert.ok(backup.manifest);

    const report = await runKitsuFourDbImport({
      dryRun: false,
      confirm: true,
      skipEpisodes: true,
      dbClients: clients,
      backupManifest: backup.manifest,
      backupFilesVerified: true,
      kitsuClient: new KitsuApiClient({
        fetchImpl: fetchWithoutEpisodes,
        minDelayMs: 0,
        maxRetries: 0,
      }),
    });

    assert.equal(episodeEndpointCalls, 0);
    assert.equal(report.ok, true, report.blockingIssues.join("; "));
    assert.equal(report.completed, true);
    assert.equal(report.isPartial, false);
    assert.equal(report.consistencyOk, true);
    assert.equal(await countTable(clients.catalog, "catalog_anime"), 1);
    assert.equal(await countTable(clients.entities, "catalog_character"), 1);
    assert.equal(await countTable(clients.episodes, "catalog_season"), 0);
    assert.equal(await countTable(clients.episodes, "catalog_episode"), 0);
    assert.equal(await countTable(clients.episodes, "episode_sources"), 0);
    assert.equal(await countTable(clients.publicRead, "public_anime_projection"), 1);
    assert.equal(await countTable(clients.publicRead, "public_episode_projection"), 0);
    assert.equal(report.actualDbCounts?.episodes.catalog_episode, 0);
    assert.equal(report.actualDbCounts?.publicRead.public_episode_projection, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    clients.catalog.close();
    clients.entities.close();
    clients.episodes.close();
    clients.publicRead.close();
  }
});

test("runKitsuFourDbImport: follows links.next past 500 pages and detects pagination cycles", async () => {
  // 1. 502 pages without hitting legacy 500-page cap
  let pageCount = 0;
  const manyPagesFetch = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(url);
    if (parsed.pathname === "/api/edge/anime") {
      pageCount += 1;
      const offset = Number(parsed.searchParams.get("page[offset]") ?? "0");
      return Response.json({
        data: [],
        included: [],
        links:
          pageCount < 502
            ? {
                next: `https://kitsu.io/api/edge/anime?page%5Blimit%5D=20&page%5Boffset%5D=${offset + 20}`,
              }
            : { next: null },
      });
    }
    return Response.json({ data: [], included: [], links: {} });
  }) as typeof fetch;

  const manyReport = await runKitsuFourDbImport({
    dryRun: true,
    kitsuClient: new KitsuApiClient({
      fetchImpl: manyPagesFetch,
      minDelayMs: 0,
      maxRetries: 0,
    }),
  });
  assert.equal(manyReport.pagesFetched, 502);
  assert.equal(manyReport.completed, true);

  // 2. Cycle detection in links.next
  const cycleFetch = (async () =>
    Response.json({
      data: [],
      included: [],
      links: {
        next: "https://kitsu.io/api/edge/anime?page%5Blimit%5D=20&page%5Boffset%5D=0",
      },
    })) as typeof fetch;

  const cycleReport = await runKitsuFourDbImport({
    dryRun: true,
    kitsuClient: new KitsuApiClient({
      fetchImpl: cycleFetch,
      minDelayMs: 0,
      maxRetries: 0,
    }),
  });
  assert.equal(cycleReport.completed, false);
  assert.ok(cycleReport.anomalies.some((a) => /ciclo|cycle/i.test(a)));
});

test("runKitsuFourDbImport: validates full 4-DB consistency post-import and records partialCommitState on mid-DB failure", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hikari-import-exec-test-"));
  const clients = {
    catalog: await createHikariCatalogDb(),
    entities: await createHikariEntitiesDb(),
    episodes: await createHikariEpisodesDb(),
    publicRead: await createHikariPublicReadDb(),
  };

  try {
    const backup = await createAndVerifyFourDbBackups(clients, {
      outputDir: dir,
      batchId: "import-exec-backup",
      targetHostnames: TEST_TURSO_TARGET_HOSTNAMES,
    });
    assert.ok(backup.manifest);

    // Full valid execute
    const report = await runKitsuFourDbImport({
      dryRun: false,
      confirm: true,
      dbClients: clients,
      backupManifest: backup.manifest,
      backupFilesVerified: true,
      kitsuClient: new KitsuApiClient({
        fetchImpl: createMockSingleAnimeKitsuFetch(),
        minDelayMs: 0,
        maxRetries: 0,
      }),
    });
    assert.equal(report.ok, true, report.blockingIssues.join("; "));
    assert.equal(report.completed, true);
    assert.equal(report.isPartial, false);
    assert.equal(report.crossDatabaseAtomicity, false);
    assert.equal(report.consistencyOk, true);
    assert.equal(report.actualDbCounts?.catalog.catalog_anime, 1);
    assert.equal(report.actualDbCounts?.entities.catalog_character, 1);
    assert.equal(report.actualDbCounts?.episodes.catalog_episode, 1);
    assert.equal(report.actualDbCounts?.publicRead.public_anime_projection, 1);

    // Simulate entities commit failure after catalog committed on anime 2
    const origBatch = clients.entities.batch.bind(clients.entities);
    let failNextEntitiesWrite = true;
    clients.entities.batch = (async (stmts: Parameters<Client["batch"]>[0], mode?: Parameters<Client["batch"]>[1]) => {
      if (failNextEntitiesWrite) {
        failNextEntitiesWrite = false;
        throw new Error("simulated_entities_commit_error");
      }
      return origBatch(stmts, mode);
    }) as Client["batch"];

    const origTx = clients.entities.transaction.bind(clients.entities);
    let txCount = 0;
    clients.entities.transaction = (async (mode?: Parameters<Client["transaction"]>[0]) => {
      txCount += 1;
      const tx = await origTx(mode);
      // Skip probe tx (txCount === 1), fail first real entities write tx
      if (txCount === 2) {
        const origExec = tx.execute.bind(tx);
        tx.execute = (async (stmt: Parameters<typeof tx.execute>[0]) => {
          const sql = typeof stmt === "string" ? stmt : stmt.sql;
          if (/INSERT\s+INTO/i.test(sql)) {
            throw new Error("simulated_entities_tx_error");
          }
          return origExec(stmt);
        }) as typeof tx.execute;
      }
      return tx;
    }) as Client["transaction"];

    await assert.rejects(
      () =>
        runKitsuFourDbImport({
          dryRun: false,
          confirm: true,
          dbClients: clients,
          backupManifest: backup.manifest,
          backupFilesVerified: true,
          kitsuClient: new KitsuApiClient({
            fetchImpl: createMockSingleAnimeKitsuFetch({ animeId: "2", title: "Trigun" }),
            minDelayMs: 0,
            maxRetries: 0,
          }),
        }),
      (err: unknown) => {
        assert.ok(err instanceof ImportIncompleteError);
        assert.ok(err.report.partialCommitState);
        assert.equal(err.report.publicReadReconciled, false);
        assert.ok(err.report.partialCommitState.committedDbs.includes("hikari-catalog"));
        assert.equal(err.report.partialCommitState.failedDb, "hikari-entities");
        return true;
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
    clients.catalog.close();
    clients.entities.close();
    clients.episodes.close();
    clients.publicRead.close();
  }
});

test("validateFourDbConsistency: detects orphans in aliases, entities, episodes, and FTS5 duplicates/orphans", async () => {
  const clients = await createSeededFourDbs();
  try {
    // Disable FK enforcement only to inject synthetic orphan rows for validator coverage
    await clients.catalog.execute(`PRAGMA foreign_keys = OFF`);
    await clients.entities.execute(`PRAGMA foreign_keys = OFF`);
    await clients.episodes.execute(`PRAGMA foreign_keys = OFF`);

    // Inject orphans and duplicate FTS5 row
    await clients.catalog.execute({
      sql: `INSERT INTO "anime_alias" ("anime_id", "alias", "alias_norm") VALUES (?, ?, ?)`,
      args: ["missing-anime", "Ghost", "ghost"],
    });
    await clients.catalog.execute({
      sql: `INSERT INTO "catalog_anime_id_alias" ("old_id", "current_id") VALUES (?, ?)`,
      args: ["old-missing", "missing-anime"],
    });
    await clients.catalog.execute({
      sql: `INSERT INTO "catalog_anime_fts" ("anime_id", "combined_text") VALUES (?, ?)`,
      args: ["kitsu-1", "duplicate"],
    });
    await clients.catalog.execute({
      sql: `INSERT INTO "catalog_anime_fts" ("anime_id", "combined_text") VALUES (?, ?)`,
      args: ["ghost-fts", "orphan"],
    });
    await clients.entities.execute({
      sql: `INSERT INTO "anime_character" ("animeId", "characterId", "role") VALUES (?, ?, ?)`,
      args: ["kitsu-1", "missing-char", "supporting"],
    });
    await clients.entities.execute({
      sql: `INSERT INTO "character_voice_actor" ("animeId", "characterId", "personId", "language") VALUES (?, ?, ?, ?)`,
      args: ["kitsu-1", "kitsu-char-1", "missing-person", "English"],
    });
    await clients.entities.execute({
      sql: `INSERT INTO "anime_studio" ("animeId", "studioId", "isMain") VALUES (?, ?, ?)`,
      args: ["kitsu-1", "missing-studio", 0],
    });
    await clients.entities.execute({
      sql: `INSERT INTO "anime_company" ("animeId", "companyId", "role") VALUES (?, ?, ?)`,
      args: ["kitsu-1", "missing-company", "licensor"],
    });
    await clients.entities.execute({
      sql: `INSERT INTO "anime_staff" ("animeId", "personId", "role") VALUES (?, ?, ?)`,
      args: ["kitsu-1", "missing-staff", "Director"],
    });
    await clients.episodes.execute({
      sql: `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title") VALUES (?, ?, ?, ?, ?)`,
      args: ["kitsu-ep-1-s9-1", "kitsu-1", 9, 1, "Orphan Season Ep"],
    });

    const report = await validateFourDbConsistency(clients);
    assert.equal(report.ok, false);
    assert.deepEqual(report.orphanAnimeAliasIds, ["missing-anime"]);
    assert.deepEqual(report.orphanIdAliasCurrentIds, ["missing-anime"]);
    assert.deepEqual(report.duplicateFtsAnimeIds, ["kitsu-1"]);
    assert.deepEqual(report.orphanFtsAnimeIds, ["ghost-fts"]);
    assert.deepEqual(report.orphanAnimeCharacterIds, ["kitsu-1::missing-char"]);
    assert.ok(report.orphanVoiceActorRefs.length >= 1);
    assert.deepEqual(report.orphanAnimeStudioIds, ["missing-studio"]);
    assert.deepEqual(report.orphanAnimeCompanyIds, ["missing-company"]);
    assert.deepEqual(report.orphanAnimeStaffPersonIds, ["missing-staff"]);
    assert.deepEqual(report.orphanEpisodeSeasonKeys, ["kitsu-1::9"]);
    assert.ok(report.legacyEntityRowsInCatalog.catalog_character === 1);
  } finally {
    clients.catalog.close();
    clients.entities.close();
    clients.episodes.close();
    clients.publicRead.close();
  }
});

test("CLI guardrails: reject partial import/cleanup flags on --execute and report missing Turso env on backup --dry-run", () => {
  // 1. import CLI rejects --execute --max-pages=1
  let importErr: string | null = null;
  try {
    execFileSync(
      "npx",
      ["tsx", "--tsconfig", "tsconfig.kitsu-test.json", "scripts/import-kitsu-four-db.ts", "--execute", "--confirm", "--max-pages=1"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
  } catch (err) {
    const e = err as { stderr?: string; stdout?: string; status?: number };
    assert.notEqual(e.status, 0);
    importErr = `${e.stdout ?? ""}\n${e.stderr ?? ""}`;
  }
  assert.ok(importErr, "Expected import CLI to fail with --execute --max-pages=1");

  // --skip-episodes é permitido; sem manifesto, a execução avança até o gate de backup.
  let skipEpisodesErr: string | null = null;
  try {
    execFileSync(
      "npx",
      ["tsx", "--tsconfig", "tsconfig.kitsu-test.json", "scripts/import-kitsu-four-db.ts", "--execute", "--confirm", "--skip-episodes"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
  } catch (err) {
    const e = err as { stderr?: string; stdout?: string; status?: number };
    assert.notEqual(e.status, 0);
    skipEpisodesErr = `${e.stdout ?? ""}\\n${e.stderr ?? ""}`;
  }
  assert.ok(skipEpisodesErr);
  assert.match(skipEpisodesErr, /Importação legada bloqueada/);

  // 2. replace CLI rejects --execute --only=hikari-catalog
  let replaceErr: string | null = null;
  try {
    execFileSync(
      "npx",
      [
        "tsx",
        "--tsconfig",
        "tsconfig.kitsu-test.json",
        "scripts/replace-turso-content.ts",
        "--execute",
        "--confirm",
        "--target-confirm=FOUR_DBS",
        "--only=hikari-catalog",
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
  } catch (err) {
    const e = err as { stderr?: string; stdout?: string; status?: number };
    assert.notEqual(e.status, 0);
    replaceErr = `${e.stdout ?? ""}\n${e.stderr ?? ""}`;
  }
  assert.ok(replaceErr, "Expected replace CLI to fail with --execute --only=hikari-catalog");

  // 3. backup CLI --dry-run reports mode DRY_RUN without writing dumps
  const backupOut = execFileSync(
    "npx",
    ["tsx", "--tsconfig", "tsconfig.kitsu-test.json", "scripts/backup-kitsu-four-db.ts", "--dry-run"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  assert.match(backupOut, /DRY_RUN/);
});
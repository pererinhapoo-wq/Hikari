import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createClient } from "@libsql/client/node";
import {
  EXPECTED_ENTITIES_INDEXES,
  FK_SAFE_DELETE_ORDER,
  FK_SAFE_INSERT_ORDER,
  FOUR_DB_CONFIRMATION_TOKEN,
  OfflineExecutionBlockedError,
  CircuitBreakerOpenError,
  DEFAULT_BATCH_CONFIG,
  DEFAULT_BUDGET_LIMITS,
  REAL_EXECUTION_LOCKED_PENDING_AUDIT,
  assertRealExecutionAuthorized,
  buildOfflineDryRunPlan,
  estimateOfflineStagingBatchCounts,
  classifyExecutionError,
  createCheckpoint,
  getExpectedIndexSummary,
  initializeLocalFourDbSchemas,
  loadAndValidateCheckpoint,
  prepareOfflineFourDbImport,
  runTableBatchesWithCheckpoint,
  runWithCatalogTriggersSuspendedAndRebuildFts5,
  saveCheckpointAtomic,
  splitStatementsIntoConservativeBatches,
  validateRealExecutionAuthorization,
  writeOfflineStagingManifest,
} from "../src/lib/kitsu-import/offline-four-db";
import {
  buildTestZipBuffer,
  validateAndExtractZip,
} from "../src/lib/kitsu-import/offline-zip";
import {
  TURSO_CATALOG_PRIMARY_EXPECTED_INDEXES,
  TURSO_EPISODES_EXPECTED_INDEXES,
  TURSO_EXPECTED_SEARCH_TRIGGERS,
  TURSO_EXPECTED_TRIGGER_SQL_DEFINITIONS,
  TURSO_PUBLIC_READ_EXPECTED_INDEXES,
  normalizeSqliteObjectSql,
} from "../src/lib/turso-catalog-config";
import { readTursoCatalogPrimaryConfig } from "../src/lib/turso-catalog";
import { verifyOfflineStagingArtifact } from "../src/lib/kitsu-import/offline-staging-recovery";
import { createOfflineFourDbSchemaPlan } from "../src/lib/turso-four-db-migrations.server";

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

test("offline planner retains conservative per-request batch limits", () => {
  assert.equal(DEFAULT_BATCH_CONFIG.batchSize, 125);
  assert.equal(DEFAULT_BATCH_CONFIG.maxStatementsPerBatch, 150);
  assert.equal(DEFAULT_BATCH_CONFIG.maxParamsPerBatch, 900);
  assert.equal(DEFAULT_BATCH_CONFIG.maxPayloadBytesPerBatch, 256 * 1024);
});

function toJsonl(records: object[]): string {
  return records.length === 0 ? "" : `${records.map((r) => JSON.stringify(r)).join("\n")}\n`;
}

interface SyntheticArtifacts {
  root: string;
  catalogZip: string;
  entitiesZip: string;
  episodesZip: string;
  catalogDir: string;
  entitiesDir: string;
  episodesDir: string;
}

function createSyntheticArtifacts(options?: {
  mutateCatalogLine?: (lines: object[]) => object[];
  mutateCatalogRaw?: (raw: string) => string;
  mutateCatalogSha?: (sha: string) => string;
  mutateEntities?: Partial<Record<string, object[]>>;
  mutateEpisodes?: { seasons?: object[]; episodes?: object[]; rawKitsuEpisodes?: object[] };
  episodesManifestVersion?: 1 | 2;
  addEpisodeSlotConflict?: boolean;
  addOrphanEpisodeAnime?: boolean;
  skipZip?: boolean;
}): SyntheticArtifacts {
  const root = mkdtempSync(join(tmpdir(), "hikari-offline-test-"));
  const catalogDir = join(root, "catalog");
  const entitiesDir = join(root, "entities");
  const episodesDir = join(root, "episodes");

  const defaultCatalogLines: object[] = [
    {
      anime: {
        id: "kitsu-1",
        title: "Cowboy Bebop",
        anilistId: 1,
        malId: 1,
        kitsuId: 1,
        titleRomaji: "Cowboy Bebop",
        titleEnglish: "Cowboy Bebop",
        titleNative: "カウボーイビバップ",
        cover: "https://example.invalid/cover-1.jpg",
        banner: "https://example.invalid/banner-1.jpg",
        synopsis: "Bounty hunters in space.",
        format: "TV",
        status: "FINISHED",
        episodesCount: 26,
        year: 1998,
        season: "SPRING",
        genres: ["Action", "Sci-Fi"],
        trailerId: null,
        title_norm: "cowboy bebop",
        search_blob: "cowboy bebop カウボーイビバップ",
        hidden: 0,
        score: 88,
        popularity: 1000,
        trending: 50,
        country_of_origin: "JP",
      },
      aliases: [
        { anime_id: "kitsu-1", alias: "CB", alias_norm: "cb" },
        { anime_id: "kitsu-1", alias: "カウボーイビバップ", alias_norm: "カウボーイビバップ" },
      ],
      idAliases: [
        {
          old_id: "legacy-kitsu-1",
          current_id: "kitsu-1",
          anilist_id: 1,
          mal_id: 1,
          kitsu_id: 1,
          title_norm: "cowboy bebop",
          format: "TV",
          year: 1998,
          is_dubbed: 0,
        },
      ],
    },
    {
      anime: {
        id: "kitsu-2",
        title: "Trigun",
        anilistId: 6,
        malId: 6,
        kitsuId: 2,
        titleRomaji: "Trigun",
        titleEnglish: "Trigun",
        titleNative: "トライガン",
        cover: "https://example.invalid/cover-2.jpg",
        banner: null,
        synopsis: null,
        format: "TV",
        status: "FINISHED",
        episodesCount: 26,
        year: 1998,
        season: "SPRING",
        genres: ["Action"],
        trailerId: null,
        title_norm: "trigun",
        search_blob: "trigun トライガン",
        hidden: 0,
        score: 82,
        popularity: 800,
        trending: 20,
        country_of_origin: "JP",
      },
      aliases: [
        { anime_id: "kitsu-2", alias: "Vash", alias_norm: "vash" },
      ],
      idAliases: [
        {
          old_id: "legacy-kitsu-2",
          current_id: "kitsu-2",
          anilist_id: 6,
          mal_id: 6,
          kitsu_id: 2,
          title_norm: "trigun",
          format: "TV",
          year: 1998,
          is_dubbed: 0,
        },
      ],
    },
  ];

  const catalogLines = options?.mutateCatalogLine ? options.mutateCatalogLine(defaultCatalogLines) : defaultCatalogLines;
  const catalogRaw = options?.mutateCatalogRaw ? options.mutateCatalogRaw(toJsonl(catalogLines)) : toJsonl(catalogLines);
  const catalogSha = options?.mutateCatalogSha ? options.mutateCatalogSha(sha256(catalogRaw)) : sha256(catalogRaw);
  const catalogManifest = {
    version: 1,
    source: "https://kitsu.io/api/edge",
    generatedAt: "2026-12-28T00:00:00.000Z",
    pagesFetched: 1,
    animeRecords: catalogLines.length,
    uniqueKitsuIds: catalogLines.length,
    duplicateRecords: 0,
    failedRequests: 0,
    recoveredFailures: 0,
    unrecoveredFailures: 0,
    expectedAnimeCount: catalogLines.length,
    paginationComplete: true,
    dataFile: "catalog-anime.jsonl",
    sha256: catalogSha,
  };

  // Includes duplicate studio name ("Sunrise" vs "sunrise") and duplicate company name ("Bandai" vs "Bandai ")
  // to verify local canonical deduplication & remapping without remote queries!
  const entityData: Record<string, object[]> = {
    characters: [
      { id: "char-1", name: "Spike Spiegel", nativeName: "スパイク", imageUrl: null, description: null },
    ],
    people: [
      { id: "person-1", name: "Koichi Yamadera", nativeName: null, imageUrl: null, biography: null },
      { id: "person-2", name: "Shinichiro Watanabe", nativeName: null, imageUrl: null, biography: null },
    ],
    studios: [
      { id: "studio-1", name: "Sunrise", logoUrl: null, establishedYear: 1972, description: null },
      { id: "studio-2", name: "sunrise", logoUrl: "https://example.invalid/sunrise.png", establishedYear: null, description: "Merged" },
    ],
    companies: [
      { id: "company-1", name: "Bandai Visual", logoUrl: null, website: null },
      { id: "company-2", name: "Bandai Visual ", logoUrl: null, website: "https://bandai.invalid" },
    ],
    "anime-characters": [
      { animeId: "kitsu-1", characterId: "char-1", role: "main" },
    ],
    "character-voice-actors": [
      { animeId: "kitsu-1", characterId: "char-1", personId: "person-1", language: "Japanese" },
    ],
    "anime-staff": [
      { animeId: "kitsu-1", personId: "person-2", role: "Director" },
    ],
    "anime-studios": [
      { animeId: "kitsu-1", studioId: "studio-1", isMain: 0 },
      { animeId: "kitsu-1", studioId: "studio-2", isMain: 1 }, // collides after merge -> should keep isMain=1!
      { animeId: "kitsu-2", studioId: "studio-2", isMain: 1 }, // remapped to studio-1
    ],
    "anime-companies": [
      { animeId: "kitsu-1", companyId: "company-1", role: "producer" },
      { animeId: "kitsu-1", companyId: "company-2", role: "producer" }, // collides after merge -> deduped
      { animeId: "kitsu-2", companyId: "company-2", role: "licensor" }, // remapped to company-1
    ],
    ...(options?.mutateEntities ?? {}),
  };

  const entityFilesManifest: Record<string, { file: string; sha256: string }> = {};
  const entityRecordsManifest: Record<string, number> = {};
  const entityZipFiles: Array<{ name: string; content: string }> = [];
  for (const [name, records] of Object.entries(entityData)) {
    const raw = toJsonl(records);
    entityFilesManifest[name] = { file: `${name}.jsonl`, sha256: sha256(raw) };
    entityRecordsManifest[name] = records.length;
    entityZipFiles.push({ name: `${name}.jsonl`, content: raw });
  }
  const entitiesManifest = {
    version: 1,
    source: "https://kitsu.io/api/edge",
    generatedAt: "2026-12-28T00:00:00.000Z",
    animeRecords: catalogLines.length + (options?.addOrphanEpisodeAnime ? 1 : 0),
    animePagesFetched: 1,
    relationPagesFetched: 1,
    pagesFetched: 2,
    expectedAnimeCount: catalogLines.length,
    duplicateRecords: Object.fromEntries(Object.keys(entityData).map((k) => [k, 0])),
    records: entityRecordsManifest,
    files: entityFilesManifest,
    recoveredFailures: 0,
    unrecoveredFailures: 0,
    warningCount: 0,
    paginationComplete: true,
  };
  entityZipFiles.push({ name: "manifest.json", content: JSON.stringify(entitiesManifest, null, 2) });

  const seasons = options?.mutateEpisodes?.seasons ?? [
    { animeId: "kitsu-1", number: 1, title: "Temporada 1", position: 0 },
    { animeId: "kitsu-2", number: 1, title: "Temporada 1", position: 0 },
  ];
  const episodes = options?.mutateEpisodes?.episodes ?? [
    {
      id: "kitsu-ep-1-100",
      animeId: "kitsu-1",
      seasonNumber: 1,
      number: 1,
      title: "Asteroid Blues",
      duration: "24 min",
      synopsis: "Spike and Jet hunt Asimov.",
      published: 1,
      publishedAt: "1998-04-03",
    },
    {
      id: "kitsu-ep-1-101",
      animeId: "kitsu-1",
      seasonNumber: 1,
      number: 2,
      title: "Stray Dog Strut",
      duration: "24 min",
      synopsis: null,
      published: 1,
      publishedAt: "1998-04-10",
    },
    {
      id: "kitsu-ep-2-200",
      animeId: "kitsu-2",
      seasonNumber: 1,
      number: 1,
      title: "The $$60 Billion Man",
      duration: "24 min",
      synopsis: null,
      published: 1,
      publishedAt: null,
    },
  ];
  if (options?.addOrphanEpisodeAnime && !options?.mutateEpisodes?.episodes && !options?.mutateEpisodes?.seasons) {
    seasons.push({ animeId: "kitsu-3", number: 1, title: "Temporada preservada fora do catálogo", position: 0 });
    episodes.push({
      ...episodes[0]!,
      id: "kitsu-ep-3-300",
      animeId: "kitsu-3",
      number: 1,
      title: "Episódio preservado fora do catálogo",
    });
  }
  if (options?.addEpisodeSlotConflict && !options?.mutateEpisodes?.episodes) {
    episodes.push({ ...episodes[0]!, id: "kitsu-ep-conflict", title: "Conflicting slot" });
  }
  const rawKitsuEpisodes = options?.mutateEpisodes?.rawKitsuEpisodes ?? [
    { animeId: "kitsu-1", kitsuEpisodeId: "100", recordKey: "1::100", resource: { id: "100", type: "episodes", attributes: { number: 1 } } },
    { animeId: "kitsu-1", kitsuEpisodeId: "101", recordKey: "1::101", resource: { id: "101", type: "episodes", attributes: { number: 2 } } },
    { animeId: "kitsu-2", kitsuEpisodeId: "200", recordKey: "2::200", resource: { id: "200", type: "episodes", attributes: { number: 1 } } },
    // Extra anomalous raw audit record NOT present in normalized episodes.jsonl:
    { animeId: "kitsu-2", kitsuEpisodeId: "999", recordKey: "2::999", resource: { id: "999", type: "episodes", attributes: { number: 0 } } },
  ];

  const seasonsRaw = toJsonl(seasons);
  const episodesRaw = toJsonl(episodes);
  const rawKitsuRaw = toJsonl(rawKitsuEpisodes);
  const episodesManifestVersion = options?.episodesManifestVersion ?? 2;
  const episodesManifest = {
    version: episodesManifestVersion,
    source: "https://kitsu.io/api/edge",
    generatedAt: "2026-12-28T00:00:00.000Z",
    animeRecords: catalogLines.length + (options?.addOrphanEpisodeAnime ? 1 : 0),
    animePagesFetched: 1,
    animeListRetries: 0,
    episodePagesFetched: 1,
    pagesFetched: 2,
    expectedAnimeCount: catalogLines.length + (options?.addOrphanEpisodeAnime ? 1 : 0),
    duplicateRecords: { seasons: 0, episodes: 0, "kitsu-episodes": 0 },
    records: { seasons: seasons.length, episodes: episodes.length, "kitsu-episodes": rawKitsuEpisodes.length },
    files: {
      seasons: { file: "seasons.jsonl", sha256: sha256(seasonsRaw) },
      episodes: { file: "episodes.jsonl", sha256: sha256(episodesRaw) },
      "kitsu-episodes": { file: "kitsu-episodes.jsonl", sha256: sha256(rawKitsuRaw) },
    },
    missingEpisodeAirdates: 1,
    missingEpisodeSynopses: 2,
    recoveredFailures: 0,
    unrecoveredFailures: 0,
    warningCount: 0,
    paginationComplete: true,
    ...(episodesManifestVersion === 2
      ? { exportComplete: true, processedAnimeIds: options?.addOrphanEpisodeAnime ? ["1", "2", "3"] : ["1", "2"], failedAnime: [] }
      : {}),
  };

  const catalogZip = join(root, "catalog.zip");
  const entitiesZip = join(root, "entities.zip");
  const episodesZip = join(root, "episodes.zip");

  const catalogFiles = [
    { name: "manifest.json", content: JSON.stringify(catalogManifest, null, 2) },
    { name: "catalog-anime.jsonl", content: catalogRaw },
  ];
  const episodeFiles = [
    { name: "manifest.json", content: JSON.stringify(episodesManifest, null, 2) },
    { name: "seasons.jsonl", content: seasonsRaw },
    { name: "episodes.jsonl", content: episodesRaw },
    { name: "kitsu-episodes.jsonl", content: rawKitsuRaw },
  ];

  if (!options?.skipZip) {
    writeFileSync(catalogZip, buildTestZipBuffer(catalogFiles));
    writeFileSync(entitiesZip, buildTestZipBuffer(entityZipFiles));
    writeFileSync(episodesZip, buildTestZipBuffer(episodeFiles));
  }

  return { root, catalogZip, entitiesZip, episodesZip, catalogDir, entitiesDir, episodesDir };
}

test("1. Full offline preparation preserves distinct studio/company names, Public Read, FTS5 & 6 triggers", async () => {
  const savedFetch = globalThis.fetch;
  globalThis.fetch = (() => {
    throw new Error("Rede externa proibida no importador offline!");
  }) as typeof fetch;

  const savedCatalogPrimaryUrl = process.env.TURSO_CATALOG_PRIMARY_DATABASE_URL;
  const savedLegacyUrl = process.env.TURSO_CATALOG_DATABASE_URL;
  delete process.env.TURSO_CATALOG_PRIMARY_DATABASE_URL;
  delete process.env.TURSO_CATALOG_DATABASE_URL;

  const fx = createSyntheticArtifacts();
  const workDir = join(fx.root, "work");
  try {
    const report = await prepareOfflineFourDbImport({
      catalogPath: fx.catalogZip,
      entitiesPath: fx.entitiesZip,
      episodesPath: fx.episodesZip,
      workDir,
      keepStagingDbs: true,
      strictExpectedCounts: false,
    });

    assert.equal(report.ok, true, `Erros inesperados: ${report.integrityErrors.join("; ")}`);
    assert.equal(report.zeroTursoAccessConfirmed, true);
    assert.equal(report.zeroExternalRequestsConfirmed, true);
    assert.equal(report.kitsuEpisodesRawAuditImported, false);

    // Validated counts
    assert.equal(report.counts.catalog.animes, 2);
    assert.equal(report.counts.catalog.aliases, 3);
    assert.equal(report.counts.catalog.idAliases, 2);
    assert.equal(report.counts.entities.studios, 2, "Diferenças de maiúsculas/minúsculas não podem mesclar entidades");
    assert.equal(report.counts.entities.companies, 2, "Diferenças de espaços não podem mesclar entidades");
    assert.equal(report.counts.entities.animeStudios, 3);
    assert.equal(report.counts.entities.animeCompanies, 3);
    assert.equal(report.counts.episodes.seasons, 2);
    assert.equal(report.counts.episodes.episodes, 3);
    assert.equal(report.counts.episodes.rawAuditKitsuEpisodes, 4, "kitsu-episodes.jsonl deve ser auditado com 4 registros");
    assert.equal(report.counts.publicRead.publicEpisodeProjection, 3);

    // Deduplication report
    assert.equal(report.deduplication.studioNameMerges.length, 0);
    assert.equal(report.deduplication.companyNameMerges.length, 0);
    assert.equal(report.deduplication.dedupedAnimeStudioCollisions, 0);
    assert.equal(report.deduplication.dedupedAnimeCompanyCollisions, 0);

    // FTS5 & 6 triggers verified
    assert.equal(report.staging.fts5.integrityCheck, "ok");
    assert.equal(report.staging.fts5.triggersExactMatch, true);
    assert.equal(report.staging.fts5.triggersAfter.length, 6);
    assert.equal(report.staging.fts5.indexedRows, 2);
    assert.equal(report.staging.fts5.aliasTriggerRebuildsAvoided, 3);

    // Verify staged SQLite DB contents directly
    const catalogDb = createClient({ url: `file:${report.staging.catalogDbPath}` });
    const entitiesDb = createClient({ url: `file:${report.staging.entitiesDbPath}` });
    const episodesDb = createClient({ url: `file:${report.staging.episodesDbPath}` });
    const publicDb = createClient({ url: `file:${report.staging.publicReadDbPath}` });

    try {
      // Real FTS5 trigram query works (including Japanese + alias!)
      const ftsHit = await catalogDb.execute({
        sql: `SELECT "anime_id" FROM "catalog_anime_fts" WHERE "catalog_anime_fts" MATCH ?`,
        args: ['"bebop"'],
      });
      assert.equal(ftsHit.rows.length, 1);
      assert.equal(ftsHit.rows[0]?.anime_id, "kitsu-1");

      const ftsAliasHit = await catalogDb.execute({
        sql: `SELECT "anime_id" FROM "catalog_anime_fts" WHERE "catalog_anime_fts" MATCH ?`,
        args: ['"vash"'],
      });
      assert.equal(ftsAliasHit.rows.length, 1);
      assert.equal(ftsAliasHit.rows[0]?.anime_id, "kitsu-2");

      // Confirm exact index sets on all 4 DBs
      const getIndexes = async (c: ReturnType<typeof createClient>) => {
        const res = await c.execute(`SELECT "name" FROM "sqlite_master" WHERE "type" = 'index' AND "name" NOT LIKE 'sqlite_%'`);
        return res.rows.map((r) => String(r.name));
      };
      const catIdx = await getIndexes(catalogDb);
      for (const idx of TURSO_CATALOG_PRIMARY_EXPECTED_INDEXES) {
        assert.ok(catIdx.includes(idx), `Índice ausente em catalog: ${idx}`);
      }
      const entIdx = await getIndexes(entitiesDb);
      for (const idx of EXPECTED_ENTITIES_INDEXES) {
        assert.ok(entIdx.includes(idx), `Índice ausente em entities: ${idx}`);
      }
      const epIdx = await getIndexes(episodesDb);
      for (const idx of TURSO_EPISODES_EXPECTED_INDEXES) {
        assert.ok(epIdx.includes(idx), `Índice ausente em episodes: ${idx}`);
      }
      const pubIdx = await getIndexes(publicDb);
      for (const idx of TURSO_PUBLIC_READ_EXPECTED_INDEXES) {
        assert.ok(pubIdx.includes(idx), `Índice ausente em public-read: ${idx}`);
      }

      // SQLite UNIQUE(name) uses exact BINARY semantics by default: keep case/space variants.
      const studioNames = await entitiesDb.execute(
        `SELECT "id", "name" FROM "catalog_studio" ORDER BY "id"`,
      );
      assert.deepEqual(studioNames.rows.map((r) => [String(r.id), String(r.name)]), [
        ["studio-1", "Sunrise"],
        ["studio-2", "sunrise"],
      ]);
      const companyNames = await entitiesDb.execute(
        `SELECT "id", "name" FROM "catalog_company" ORDER BY "id"`,
      );
      assert.deepEqual(companyNames.rows.map((r) => [String(r.id), String(r.name)]), [
        ["company-1", "Bandai Visual"],
        ["company-2", "Bandai Visual "],
      ]);
      const studioRel = await entitiesDb.execute(
        `SELECT "studioId", "isMain" FROM "anime_studio" WHERE "animeId" = 'kitsu-1' ORDER BY "studioId"`,
      );
      assert.deepEqual(studioRel.rows.map((r) => [String(r.studioId), Number(r.isMain)]), [
        ["studio-1", 0],
        ["studio-2", 1],
      ]);

      // Confirm raw kitsu-episodes.jsonl was NOT imported into any table in hikari-episodes
      const epTables = await episodesDb.execute(`SELECT "name" FROM "sqlite_master" WHERE "type" = 'table'`);
      const epTableNames = epTables.rows.map((r) => String(r.name));
      assert.ok(!epTableNames.some((n) => n.toLowerCase().includes("kitsu_episode")));
      const epCount = await episodesDb.execute(`SELECT COUNT(*) AS cnt FROM "catalog_episode"`);
      assert.equal(Number(epCount.rows[0]?.cnt), 3);

      // Public Read policy: source_count = 0, has_playable_source = 0, accurate aggregates
      const pubEp = await publicDb.execute(
        `SELECT "source_count", "has_playable_source" FROM "public_episode_projection"`,
      );
      assert.equal(pubEp.rows.length, 3);
      for (const row of pubEp.rows) {
        assert.equal(Number(row.source_count), 0);
        assert.equal(Number(row.has_playable_source), 0);
      }
      const pubAnime1 = await publicDb.execute(
        `SELECT "published_episode_count", "first_episode_published_at", "latest_episode_published_at"
         FROM "public_anime_projection" WHERE "anime_id" = 'kitsu-1'`,
      );
      assert.equal(Number(pubAnime1.rows[0]?.published_episode_count), 2);
      assert.equal(pubAnime1.rows[0]?.first_episode_published_at, "1998-04-03");
      assert.equal(pubAnime1.rows[0]?.latest_episode_published_at, "1998-04-10");
    } finally {
      catalogDb.close();
      entitiesDb.close();
      episodesDb.close();
      publicDb.close();
    }
  } finally {
    globalThis.fetch = savedFetch;
    if (savedCatalogPrimaryUrl !== undefined) process.env.TURSO_CATALOG_PRIMARY_DATABASE_URL = savedCatalogPrimaryUrl;
    if (savedLegacyUrl !== undefined) process.env.TURSO_CATALOG_DATABASE_URL = savedLegacyUrl;
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("Keeps all Kitsu anime when MAL/AniList IDs collide with UNIQUE catalog columns", async () => {
  const fx = createSyntheticArtifacts({
    mutateCatalogLine: (lines) => {
      const first = structuredClone(lines[0]!) as { anime: { malId: number; anilistId: number } };
      const second = structuredClone(lines[1]!) as { anime: { malId: number; anilistId: number } };
      second.anime.malId = first.anime.malId;
      second.anime.anilistId = first.anime.anilistId;
      return [first, second];
    },
  });
  const workDir = join(fx.root, "duplicate-external-id-work");
  try {
    const report = await prepareOfflineFourDbImport({
      catalogPath: fx.catalogZip,
      entitiesPath: fx.entitiesZip,
      episodesPath: fx.episodesZip,
      workDir,
      keepStagingDbs: true,
      strictExpectedCounts: false,
    });

    assert.equal(report.ok, true, report.integrityErrors.join("; "));
    assert.equal(report.counts.catalog.animes, 2, "both distinct Kitsu anime must be retained");
    assert.deepEqual(report.anomalies.duplicateMalIdsAcrossAnimes, [
      { malId: 1, animeIds: ["kitsu-1", "kitsu-2"] },
    ]);
    assert.deepEqual(report.anomalies.duplicateAnilistIdsAcrossAnimes, [
      { anilistId: 1, animeIds: ["kitsu-1", "kitsu-2"] },
    ]);
    assert.ok(
      report.anomalies.warnings.some((warning) => warning.includes("valores originais preservados")),
    );

    const catalogDb = createClient({ url: `file:${report.staging.catalogDbPath}` });
    try {
      const rows = await catalogDb.execute(
        `SELECT "id", "malId", "anilistId" FROM "catalog_anime" ORDER BY "id"`,
      );
      assert.deepEqual(
        rows.rows.map((row) => [String(row.id), row.malId, row.anilistId]),
        [
          ["kitsu-1", null, null],
          ["kitsu-2", null, null],
        ],
      );
      const count = await catalogDb.execute(`SELECT COUNT(*) AS cnt FROM "catalog_anime"`);
      assert.equal(Number(count.rows[0]?.cnt), 2);
    } finally {
      catalogDb.close();
    }
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("Accepts complete legacy v1 episode manifests without inventing v2-only fields", async () => {
  const fx = createSyntheticArtifacts({ episodesManifestVersion: 1 });
  try {
    const report = await prepareOfflineFourDbImport({
      catalogPath: fx.catalogZip,
      entitiesPath: fx.entitiesZip,
      episodesPath: fx.episodesZip,
      workDir: join(fx.root, "legacy-v1-work"),
      keepStagingDbs: false,
      strictExpectedCounts: false,
    });
    assert.equal(report.ok, true, `Erros inesperados: ${report.integrityErrors.join("; ")}`);
    assert.equal(report.artifacts.episodes.manifestVersion, 1);
    assert.equal(report.counts.episodes.episodes, 3);
    assert.equal(report.zeroTursoAccessConfirmed, true);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("Preserves seasons and episodes when episode snapshot contains anime absent from catalog", async () => {
  const fx = createSyntheticArtifacts({ addOrphanEpisodeAnime: true });
  try {
    const report = await prepareOfflineFourDbImport({
      catalogPath: fx.catalogZip, entitiesPath: fx.entitiesZip, episodesPath: fx.episodesZip,
      workDir: join(fx.root, "orphan-episode-anime-work"), keepStagingDbs: false, strictExpectedCounts: false,
    });
    assert.equal(report.ok, true, report.integrityErrors.join("; "));
    assert.equal(report.counts.episodes.seasons, 3);
    assert.equal(report.counts.episodes.episodes, 4);
    assert.equal(report.counts.publicRead.publicEpisodeProjection, 4);
    assert.ok(report.anomalies.warnings.some((warning) => warning.includes("Snapshots independentes de catálogo e episódios")));
    assert.equal(report.zeroTursoAccessConfirmed, true);
  } finally { rmSync(fx.root, { recursive: true, force: true }); }
});

test("Quarantines episode slot conflicts while preserving raw audit and normalized staging integrity", async () => {
  const fx = createSyntheticArtifacts({ addEpisodeSlotConflict: true });
  try {
    const report = await prepareOfflineFourDbImport({
      catalogPath: fx.catalogZip, entitiesPath: fx.entitiesZip, episodesPath: fx.episodesZip,
      workDir: join(fx.root, "slot-conflict-work"), keepStagingDbs: false, strictExpectedCounts: false,
    });
    assert.equal(report.ok, true, report.integrityErrors.join("; "));
    assert.equal(report.anomalies.quarantinedEpisodeRecords.length, 1);
    assert.equal(report.anomalies.quarantinedEpisodeRecords[0]?.id, "kitsu-ep-conflict");
    assert.equal(report.counts.episodes.episodes, 3);
    assert.equal(report.kitsuEpisodesRawAuditImported, false);
    assert.equal(report.zeroTursoAccessConfirmed, true);
  } finally { rmSync(fx.root, { recursive: true, force: true }); }
});

test("3. ZIP integrity rejects corrupted CRC-32 and path traversal entries", () => {
  const root = mkdtempSync(join(tmpdir(), "hikari-zip-test-"));
  try {
    // Corrupted CRC-32
    const goodZip = buildTestZipBuffer([{ name: "manifest.json", content: '{"ok":true}' }]);
    const badZip = Buffer.from(goodZip);
    const dataOffset = badZip.indexOf('{"ok":true}');
    badZip[dataOffset] = 0x58; // flip byte -> CRC mismatch
    const badZipPath = join(root, "corrupt.zip");
    writeFileSync(badZipPath, badZip);
    assert.throws(() => validateAndExtractZip(badZipPath, join(root, "out-bad")), /CRC-32 inválido/);

    // Path traversal attempt
    const evilZip = buildTestZipBuffer([{ name: "../escape.txt", content: "boom" }]);
    const evilZipPath = join(root, "evil.zip");
    writeFileSync(evilZipPath, evilZip);
    assert.throws(() => validateAndExtractZip(evilZipPath, join(root, "out-evil")), /path traversal/i);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("3. Detects SHA-256 mismatch and malformed JSONL", async () => {
  const fxSha = createSyntheticArtifacts({ mutateCatalogSha: () => "0".repeat(64) });
  try {
    await assert.rejects(
      () =>
        prepareOfflineFourDbImport({
          catalogPath: fxSha.catalogZip,
          entitiesPath: fxSha.entitiesZip,
          episodesPath: fxSha.episodesZip,
          strictExpectedCounts: false,
        }),
      /SHA-256 divergente/,
    );
  } finally {
    rmSync(fxSha.root, { recursive: true, force: true });
  }

  const fxJsonl = createSyntheticArtifacts({
    mutateCatalogRaw: (raw) => `${raw}{invalid-json\n`,
  });
  try {
    await assert.rejects(
      () =>
        prepareOfflineFourDbImport({
          catalogPath: fxJsonl.catalogZip,
          entitiesPath: fxJsonl.entitiesZip,
          episodesPath: fxJsonl.episodesZip,
          strictExpectedCounts: false,
        }),
      /JSON inválido/,
    );
  } finally {
    rmSync(fxJsonl.root, { recursive: true, force: true });
  }
});

test("4. Detects conflicting IDs, missing references, anomalous seasons/episodes, and identical duplicates", async () => {
  // Identical duplicate skipped cleanly; conflicting duplicate flagged
  const fxDup = createSyntheticArtifacts({
    mutateCatalogLine: (lines) => [lines[0]!, lines[0]!, lines[1]!],
  });
  try {
    const rep = await prepareOfflineFourDbImport({
      catalogPath: fxDup.catalogZip,
      entitiesPath: fxDup.entitiesZip,
      episodesPath: fxDup.episodesZip,
      strictExpectedCounts: false,
    });
    assert.equal(rep.ok, true);
    assert.equal(rep.deduplication.identicalDuplicatesSkipped.catalog_anime, 1);
  } finally {
    rmSync(fxDup.root, { recursive: true, force: true });
  }

  // Conflicting duplicate ID + kitsuId conflict
  const fxConflict = createSyntheticArtifacts({
    mutateCatalogLine: (lines) => {
      const first = structuredClone(lines[0]!) as { anime: { title: string; id: string; kitsuId: number } };
      first.anime.title = "DIFFERENT TITLE";
      const second = structuredClone(lines[1]!) as { anime: { id: string; kitsuId: number } };
      second.anime.kitsuId = 1; // collides with kitsu-1
      return [lines[0]!, first, second];
    },
  });
  try {
    const rep = await prepareOfflineFourDbImport({
      catalogPath: fxConflict.catalogZip,
      entitiesPath: fxConflict.entitiesZip,
      episodesPath: fxConflict.episodesZip,
      strictExpectedCounts: false,
    });
    assert.equal(rep.ok, false);
    assert.ok(rep.integrityErrors.some((e) => e.includes("ID duplicado conflitante")));
    assert.ok(rep.integrityErrors.some((e) => e.includes("Conflito de kitsuId")));
  } finally {
    rmSync(fxConflict.root, { recursive: true, force: true });
  }

  // A self-referencing ID alias violates the canonical CHECK constraint and
  // must be rejected during validation, before any staging INSERT is attempted.
  const fxSelfReferencingAlias = createSyntheticArtifacts({
    mutateCatalogLine: (lines) => {
      const first = structuredClone(lines[0]!) as {
        idAliases: Array<{ old_id: string; current_id: string }>;
      };
      first.idAliases[0]!.old_id = first.idAliases[0]!.current_id;
      return [first, lines[1]!];
    },
  });
  try {
    const rep = await prepareOfflineFourDbImport({
      catalogPath: fxSelfReferencingAlias.catalogZip,
      entitiesPath: fxSelfReferencingAlias.entitiesZip,
      episodesPath: fxSelfReferencingAlias.episodesZip,
      strictExpectedCounts: false,
    });
    assert.equal(rep.ok, false);
    assert.ok(
      rep.integrityErrors.some((e) =>
        e.includes("old_id e current_id devem ser IDs distintos"),
      ),
    );
  } finally {
    rmSync(fxSelfReferencingAlias.root, { recursive: true, force: true });
  }

  // Missing entity reference + anomalous season & episode
  const fxRef = createSyntheticArtifacts({
    mutateEntities: {
      "anime-characters": [
        { animeId: "kitsu-1", characterId: "char-missing", role: "main" },
      ],
      "character-voice-actors": [
        { animeId: "kitsu-1", characterId: "char-1", personId: "person-1", language: "Japanese" },
      ],
    },
    mutateEpisodes: {
      seasons: [
        { animeId: "kitsu-1", number: 0, title: "Invalid", position: 0 },
      ],
      episodes: [
        {
          id: "kitsu-ep-bad",
          animeId: "kitsu-1",
          seasonNumber: 1,
          number: -5,
          title: "Bad ep",
          duration: null,
          synopsis: null,
          published: 1,
          publishedAt: null,
        },
      ],
    },
  });
  try {
    const rep = await prepareOfflineFourDbImport({
      catalogPath: fxRef.catalogZip,
      entitiesPath: fxRef.entitiesZip,
      episodesPath: fxRef.episodesZip,
      strictExpectedCounts: false,
    });
    assert.equal(rep.ok, false);
    assert.ok(rep.integrityErrors.some((e) => e.includes("characterId=char-missing")));
    assert.ok(rep.integrityErrors.some((e) => e.includes("Temporada anômala")));
    assert.ok(rep.integrityErrors.some((e) => e.includes("Episódio anômalo")));
  } finally {
    rmSync(fxRef.root, { recursive: true, force: true });
  }
});

test("5. Preserves _turso_migrations, turso_sync_state, and restores all 6 triggers even on simulated mid-load error", async () => {
  const catalog = createClient({ url: ":memory:" });
  const entities = createClient({ url: ":memory:" });
  const episodes = createClient({ url: ":memory:" });
  const publicRead = createClient({ url: ":memory:" });
  try {
    await initializeLocalFourDbSchemas({
      "hikari-catalog-principal": catalog,
      "hikari-entities": entities,
      "hikari-episodes": episodes,
      "hikari-public-read": publicRead,
    });

    // Staging and the split provisioner must use identical canonical migrations.
    const canonicalPlan = createOfflineFourDbSchemaPlan();
    const assertMigrationHistory = async (
      client: ReturnType<typeof createClient>,
      migrations: readonly { version: number; name: string }[],
    ) => {
      const result = await client.execute(
        'SELECT "version", "name" FROM "_turso_migrations" ORDER BY "version"',
      );
      assert.deepEqual(
        result.rows.map((row) => [Number(row.version), String(row.name)]),
        migrations.map((migration) => [migration.version, migration.name]),
      );
    };
    await assertMigrationHistory(catalog, canonicalPlan.catalog);
    await assertMigrationHistory(entities, canonicalPlan.entities);
    await assertMigrationHistory(episodes, canonicalPlan.episodes);
    await assertMigrationHistory(publicRead, canonicalPlan.publicRead);

    const catalogAnimeSql = await catalog.execute(
      'SELECT "sql" FROM "sqlite_master" WHERE "type" = \'table\' AND "name" = \'catalog_anime\'',
    );
    assert.match(String(catalogAnimeSql.rows[0]?.sql), /"kitsuId" INTEGER UNIQUE/);
    assert.match(String(catalogAnimeSql.rows[0]?.sql), /"episode_history" TEXT NOT NULL DEFAULT '\[\]'/);
    const episodeIndexSql = await episodes.execute(
      'SELECT "sql" FROM "sqlite_master" WHERE "type" = \'index\' AND "name" = \'catalog_episode_pub_jday_anime_idx\'',
    );
    assert.match(String(episodeIndexSql.rows[0]?.sql), /julianday\(COALESCE\("publishedAt", "createdAt"\)\)/);
    const publicAnimeSql = await publicRead.execute(
      'SELECT "sql" FROM "sqlite_master" WHERE "type" = \'table\' AND "name" = \'public_anime_projection\'',
    );
    assert.match(String(publicAnimeSql.rows[0]?.sql), /"score" REAL/);
    const publicEpisodeSql = await publicRead.execute(
      'SELECT "sql" FROM "sqlite_master" WHERE "type" = \'table\' AND "name" = \'public_episode_projection\'',
    );
    assert.match(String(publicEpisodeSql.rows[0]?.sql), /"season_number" INTEGER NOT NULL DEFAULT 1/);

    // Seed sentinel turso_sync_state rows that MUST survive untouched
    await catalog.execute({
      sql: `INSERT INTO "turso_sync_state" ("entity", "cursor_id", "status") VALUES (?, ?, ?)`,
      args: ["catalog_anime", "sentinel-cursor-1", "ok"],
    });
    await episodes.execute({
      sql: `INSERT INTO "turso_sync_state" ("entity", "cursor_id", "status") VALUES (?, ?, ?)`,
      args: ["catalog_episode", "sentinel-ep-99", "ok"],
    });

    // Simulate failure right after dropping all 6 triggers
    await assert.rejects(
      () =>
        runWithCatalogTriggersSuspendedAndRebuildFts5(catalog, async () => undefined, {
          simulateErrorAfterDrop: true,
        }),
      /SIMULATED_MID_LOAD_FAILURE/,
    );

    // ALL 6 triggers MUST be restored with exact canonical SQL!
    const triggerRows = await catalog.execute(`SELECT "name", "sql" FROM "sqlite_master" WHERE "type" = 'trigger' ORDER BY "name"`);
    assert.equal(triggerRows.rows.length, 6);
    for (const expectedName of TURSO_EXPECTED_SEARCH_TRIGGERS) {
      const row = triggerRows.rows.find((r) => String(r.name) === expectedName);
      assert.ok(row, `Trigger não restaurado após erro: ${expectedName}`);
      assert.equal(
        normalizeSqliteObjectSql(String(row.sql)),
        normalizeSqliteObjectSql(TURSO_EXPECTED_TRIGGER_SQL_DEFINITIONS[expectedName]),
      );
    }

    // Confirm _turso_migrations and turso_sync_state remain completely intact
    const mig = await catalog.execute(`SELECT COUNT(*) AS cnt FROM "_turso_migrations"`);
    assert.ok(Number(mig.rows[0]?.cnt) >= 1);
    const syncCat = await catalog.execute(`SELECT "cursor_id" FROM "turso_sync_state" WHERE "entity" = 'catalog_anime'`);
    assert.equal(syncCat.rows[0]?.cursor_id, "sentinel-cursor-1");
    const syncEp = await episodes.execute(`SELECT "cursor_id" FROM "turso_sync_state" WHERE "entity" = 'catalog_episode'`);
    assert.equal(syncEp.rows[0]?.cursor_id, "sentinel-ep-99");
  } finally {
    catalog.close();
    entities.close();
    episodes.close();
    publicRead.close();
  }
});

test("6. Mode 2 dry-run planning separates read/write/delete/insert/FTS5/backup estimates and enforces budgets", async () => {
  const fx = createSyntheticArtifacts();
  try {
    const workDir = join(fx.root, "batch-staging");
    const prep = await prepareOfflineFourDbImport({
      catalogPath: fx.catalogZip,
      entitiesPath: fx.entitiesZip,
      episodesPath: fx.episodesZip,
      workDir,
      keepStagingDbs: true,
      strictExpectedCounts: false,
    });
    const exactBatchEstimate = await estimateOfflineStagingBatchCounts(prep);
    assert.equal(exactBatchEstimate.paramsPerStatementByTable["hikari-episodes.catalog_episode"], 22);
    assert.equal(exactBatchEstimate.insertRowsByTable["hikari-episodes.catalog_episode"], prep.counts.episodes.episodes);
    assert.equal(
      exactBatchEstimate.totalInsertBatches,
      Object.values(exactBatchEstimate.insertBatchesByTable).reduce((sum, count) => sum + count, 0),
    );
    const knownZeroCounts = Object.fromEntries(
      Object.values(FK_SAFE_DELETE_ORDER).flat().map((table) => [table, 0]),
    );
    // The planner now requires a source-payload bound for every table with rows
    // to insert. Keep this synthetic test self-contained and below the 256 KiB cap.
    const knownPayloadEstimates = Object.fromEntries(
      Object.values(FK_SAFE_INSERT_ORDER).flat().map((table) => [table, 128]),
    );
    const plan = buildOfflineDryRunPlan(prep, {
      maxSerializedRowBytesByTable: knownPayloadEstimates,
      exactInsertBatchCountsByTable: exactBatchEstimate.insertBatchesByTable,
      assumedExistingRowsPerTable: {
        ...knownZeroCounts,
        catalog_anime: 10,
        catalog_episode: 50,
        episode_sources: 5,
        "hikari-catalog-principal._turso_migrations": 0,
        "hikari-catalog-principal.turso_sync_state": 0,
        "hikari-catalog-principal.catalog_anime_fts": 10,
        "hikari-entities._turso_migrations": 0,
        "hikari-episodes._turso_migrations": 0,
        "hikari-episodes.turso_sync_state": 0,
        "hikari-public-read._turso_migrations": 0,
      },
    });

    assert.equal(plan.mode, "DRY_RUN");
    assert.equal(plan.zeroTursoAccessConfirmed, true);
    assert.equal(plan.preservationRules.syncStateCleared, false);
    assert.ok(plan.disclaimer.includes("NÃO garantem a cota exata"));
    assert.equal(plan.totals.rowsToDelete, 65);
    assert.equal(plan.missingExistingRowCountTables.length, 0);
    assert.deepEqual(plan.missingPayloadEstimateTables, []);
    assert.deepEqual(plan.oversizedPayloadEstimateTables, []);
    assert.deepEqual(plan.missingExactBatchEstimateTables, []);
    assert.equal(plan.batchEstimate.method, "exact_staging_statement_split");
    assert.equal(plan.batchEstimate.resetTransactions, 4);
    assert.equal(plan.totals.estimatedTotalBatches, exactBatchEstimate.totalInsertBatches + 4 + 12);
    assert.equal(plan.executionApprovalEligible, true);
    assert.equal(plan.ok, true);

    const planWithoutRemoteCounts = buildOfflineDryRunPlan(prep);
    assert.equal(planWithoutRemoteCounts.ok, true, "O relatório dry-run deve ser gerado mesmo sem contagens remotas");
    assert.ok(planWithoutRemoteCounts.missingExistingRowCountTables.length > 0);
    assert.equal(planWithoutRemoteCounts.executionApprovalEligible, false);
    assert.equal(plan.totals.rowsToInsert, 2 + 3 + 2 + 1 + 2 + 2 + 2 + 1 + 1 + 1 + 3 + 3 + 2 + 3 + 2 + 2 + 3);
    assert.ok(plan.totals.estimatedIndexWriteAmplification > 0);
    // Compare avoidable trigger rebuilds with new FTS documents only; the single-pass
    // total also includes deleting the pre-existing FTS rows, which is necessary work.
    assert.ok(plan.fts5Plan.naiveTriggerWritesAvoided > prep.counts.catalog.animes);
    assert.equal(plan.backupAudit.backupExecutedNow, false);
    assert.equal(plan.backupAudit.estimatedLogicalBackupReads, 75);
    assert.equal(plan.fts5Plan.existingFtsRowsDeleted, 10);
    assert.equal(plan.fts5Plan.estimatedVerificationReads, 6);
    assert.equal(plan.totals.estimatedFts5Reads, 21);
    assert.equal(plan.totals.estimatedFts5Writes, 12);
    assert.equal(
      plan.totals.estimatedRowsReadWithLogicalBackup,
      plan.totals.estimatedRowsRead + plan.totals.estimatedLogicalBackupReads,
    );
    assert.equal(
      Object.values(plan.databaseEstimates).reduce(
        (sum, estimate) => sum + estimate.estimatedTotalOpsWithLogicalBackup,
        0,
      ),
      plan.totals.estimatedTotalOpsWithLogicalBackup,
    );
    assert.equal(plan.databaseEstimates["hikari-catalog-principal"].rowsToInsert, 2 + 3 + 2);
    assert.equal(DEFAULT_BUDGET_LIMITS.maxRowsWritten, 7_000_000);
    assert.equal(DEFAULT_BUDGET_LIMITS.maxRowsRead, 50_000_000);
    assert.deepEqual(FK_SAFE_INSERT_ORDER["hikari-entities"].slice(0, 4), [
      "catalog_character",
      "catalog_studio",
      "catalog_company",
      "catalog_person",
    ]);
    assert.equal(FK_SAFE_DELETE_ORDER["hikari-episodes"][0], "episode_sources");

    // Tight budget must fail plan
    const tightPlan = buildOfflineDryRunPlan(prep, {
      budgetLimits: { maxRowsWritten: 1, maxEstimatedOps: 1, maxBatches: 1 },
    });
    assert.equal(tightPlan.budgetExceeded, true);
    assert.equal(tightPlan.ok, false);

    // Custom CLI limits cannot raise the shared Free-tier safety ceiling.
    const overFreeTierPlan = buildOfflineDryRunPlan(prep, {
      assumedExistingRowsPerTable: {
        ...knownZeroCounts,
        "hikari-catalog-principal._turso_migrations": 0,
        "hikari-catalog-principal.turso_sync_state": 0,
        "hikari-catalog-principal.catalog_anime_fts": 0,
        "hikari-entities._turso_migrations": 0,
        "hikari-episodes._turso_migrations": 0,
        "hikari-episodes.turso_sync_state": 0,
        "hikari-public-read._turso_migrations": 0,
      },
      budgetLimits: { maxRowsWritten: 10_000_000 },
    });
    assert.equal(overFreeTierPlan.budgetLimits.maxRowsWritten, 7_000_000);
    assert.equal(overFreeTierPlan.budgetExceeded, true);
    assert.ok(overFreeTierPlan.risksAndBlockers.some((item) => item.includes("teto Free conservador")));

    // Index summary matches exact audited values
    const idxSummary = getExpectedIndexSummary();
    assert.equal(idxSummary["hikari-catalog-principal"], 20);
    assert.equal(idxSummary["hikari-entities"], 6);
    assert.equal(idxSummary["hikari-episodes"], 10);
    assert.equal(idxSummary["hikari-public-read"], 11);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("6b. Persists four validated SQLite staging files with a fingerprint-bound checkpoint manifest", async () => {
  const fx = createSyntheticArtifacts();
  const workDir = join(fx.root, "persistent-staging");
  const checkpointPath = join(fx.root, "checkpoint.json");
  const manifestPath = join(fx.root, "staging-manifest.json");
  try {
    const prep = await prepareOfflineFourDbImport({
      catalogPath: fx.catalogZip,
      entitiesPath: fx.entitiesZip,
      episodesPath: fx.episodesZip,
      workDir,
      keepStagingDbs: true,
      strictExpectedCounts: false,
    });
    assert.equal(prep.ok, true);
    assert.equal(prep.staging.keptOnDisk, true);

    const checkpoint = createCheckpoint(prep.sourceFingerprintSha256, "github-actions-test-1");
    saveCheckpointAtomic(checkpointPath, checkpoint);
    const manifest = await writeOfflineStagingManifest(
      prep,
      manifestPath,
      checkpointPath,
      () => new Date("2026-12-28T00:00:00.000Z"),
    );

    assert.equal(manifest.version, 1);
    assert.equal(manifest.sourceFingerprintSha256, prep.sourceFingerprintSha256);
    assert.equal(manifest.stagingDirectory, "persistent-staging");
    assert.equal(manifest.checkpoint.runId, "github-actions-test-1");
    assert.equal(manifest.checkpoint.sha256.length, 64);
    assert.deepEqual(
      Object.keys(manifest.databases).sort(),
      [
        "hikari-catalog-principal",
        "hikari-entities",
        "hikari-episodes",
        "hikari-public-read",
      ].sort(),
    );
    for (const artifact of Object.values(manifest.databases)) {
      assert.ok(artifact.file.endsWith(".sqlite"));
      assert.ok(artifact.sizeBytes > 0);
      assert.equal(artifact.sha256.length, 64);
      assert.equal(artifact.integrityCheck, "ok");
    }

    const persistedManifest = JSON.parse(readFileSync(manifestPath, "utf8")) as typeof manifest;
    assert.deepEqual(persistedManifest, manifest);
    const persistedCheckpoint = loadAndValidateCheckpoint(checkpointPath, prep.sourceFingerprintSha256);
    assert.equal(persistedCheckpoint?.runId, "github-actions-test-1");
    const recoveryReport = await verifyOfflineStagingArtifact(fx.root, "staging-manifest.json");
    assert.equal(recoveryReport.ok, true);
    assert.equal(recoveryReport.checkpointRunId, "github-actions-test-1");
    assert.equal(recoveryReport.fts5.integrityCheck, "ok");
    assert.equal(recoveryReport.fts5.indexedRows, prep.counts.catalog.animes);
    assert.deepEqual(
      Object.keys(recoveryReport.databases).sort(),
      ["hikari-catalog-principal", "hikari-entities", "hikari-episodes", "hikari-public-read"].sort(),
    );

    const originalCheckpoint = readFileSync(checkpointPath, "utf8");
    const progressedCheckpoint = JSON.parse(originalCheckpoint) as Record<string, unknown>;
    progressedCheckpoint.resetCompletedDbs = ["hikari-catalog-principal"];
    progressedCheckpoint.state = "initialized";
    progressedCheckpoint.updatedAt = "2026-12-29T00:00:00.000Z";
    writeFileSync(checkpointPath, JSON.stringify(progressedCheckpoint, null, 2) + "\\n");
    const partialResetRecovery = await verifyOfflineStagingArtifact(fx.root, "staging-manifest.json");
    assert.equal(partialResetRecovery.ok, true, "a checkpoint paused between database reset transactions must be resumable");

    progressedCheckpoint.resetCompletedDbs = [
      "hikari-catalog-principal",
      "hikari-entities",
      "hikari-episodes",
      "hikari-public-read",
    ];
    progressedCheckpoint.resetPhaseCompleted = true;
    progressedCheckpoint.state = "running";
    progressedCheckpoint.updatedAt = "2026-12-29T00:00:00.000Z";
    writeFileSync(checkpointPath, JSON.stringify(progressedCheckpoint, null, 2) + "\\n");
    const resumedRecovery = await verifyOfflineStagingArtifact(fx.root, "staging-manifest.json");
    assert.equal(resumedRecovery.ok, true, "a structurally valid progressed checkpoint must be resumable");
    assert.notEqual(resumedRecovery.checkpointSha256, manifest.checkpoint.sha256);

    progressedCheckpoint.resetCompletedDbs = [
      "hikari-catalog-principal",
      "hikari-entities",
      "hikari-episodes",
    ];
    writeFileSync(checkpointPath, JSON.stringify(progressedCheckpoint, null, 2) + "\\n");
    await assert.rejects(
      () => verifyOfflineStagingArtifact(fx.root, "staging-manifest.json"),
      /SHA256 do checkpoint não corresponde ao manifesto e não há progresso de retomada válido/,
    );
    writeFileSync(checkpointPath, originalCheckpoint);

    writeFileSync(checkpointPath, originalCheckpoint.replace("github-actions-test-1", "tampered-run"));
    await assert.rejects(
      () => verifyOfflineStagingArtifact(fx.root, "staging-manifest.json"),
      /Checkpoint não corresponde ao fingerprint\\/runId do manifesto/,
    );
    writeFileSync(checkpointPath, originalCheckpoint);

    await assert.rejects(
      () => writeOfflineStagingManifest(
        { ...prep, sourceFingerprintSha256: sha256("different-source") },
        manifestPath,
        checkpointPath,
      ),
      /hashes de origem mudaram/,
    );
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("7. Checkpoints, resume, batch limits, transient retry, permanent error abort, and circuit breaker", async () => {
  const root = mkdtempSync(join(tmpdir(), "hikari-cp-test-"));
  const cpPath = join(root, "checkpoint.json");
  try {
    const fingerprint = sha256("source-v1");
    const cp = createCheckpoint(fingerprint, "run-1");
    saveCheckpointAtomic(cpPath, cp);

    // Reject resume when source fingerprint mismatches
    assert.throws(() => loadAndValidateCheckpoint(cpPath, sha256("source-v2")), /hashes de origem mudaram/);

    // Respect conservative batch limits
    const stmts = Array.from({ length: 10 }, (_, idx) => ({
      sql: `INSERT INTO "t" ("id", "v") VALUES (?, ?)`,
      args: [idx, `value-${idx}`],
    }));
    const batches = splitStatementsIntoConservativeBatches(stmts, {
      batchSize: 10,
      maxStatementsPerBatch: 3,
      maxParamsPerBatch: 900,
      maxPayloadBytesPerBatch: 100_000,
    });
    assert.equal(batches.length, 4); // 3, 3, 3, 1

    // Error classification
    assert.equal(classifyExecutionError(new Error("HTTP 429 Too Many Requests")), "transient");
    assert.equal(classifyExecutionError(new Error("SQLITE_BUSY: database is locked")), "transient");
    assert.equal(classifyExecutionError(new Error("ECONNREFUSED before connection")), "transient");
    assert.equal(classifyExecutionError(new Error("HTTP 503 Service Unavailable")), "ambiguous");
    assert.equal(classifyExecutionError(new Error("fetch failed")), "ambiguous");
    assert.equal(classifyExecutionError(new Error("SQLITE_CONSTRAINT: UNIQUE failed")), "permanent");
    assert.equal(classifyExecutionError(new Error("HTTP 403 Forbidden")), "permanent");

    // Transient failure succeeds on retry; permanent failure aborts immediately; resume skips confirmed batches
    const executedIndices: number[] = [];
    let transientTriggered = false;
    let stopAtBatch2 = true;
    const loaded = loadAndValidateCheckpoint(cpPath, fingerprint)!;

    await assert.rejects(
      () =>
        runTableBatchesWithCheckpoint({
          db: "hikari-catalog-principal",
          table: "catalog_anime",
          statements: stmts,
          batchConfig: { batchSize: 3, maxStatementsPerBatch: 3, maxParamsPerBatch: 900, maxPayloadBytesPerBatch: 100_000 },
          budgetLimits: { maxEstimatedOps: 1000, maxRowsRead: 1000, maxRowsWritten: 1000, maxBatches: 100, maxRetries: 2 },
          checkpoint: loaded,
          checkpointPath: cpPath,
          sleep: async () => undefined,
          random: () => 0.5,
          reconcileBatch: async () => "not_committed",
          executeBatch: async (_batch, idx) => {
            if (idx === 1 && !transientTriggered) {
              transientTriggered = true;
              throw new Error("HTTP 429 Too Many Requests");
            }
            if (idx === 2 && stopAtBatch2) {
              stopAtBatch2 = false;
              throw new Error("SQLITE_CONSTRAINT: permanent error");
            }
            executedIndices.push(idx);
          },
        }),
      /SQLITE_CONSTRAINT/,
    );

    // Batches 0 and 1 confirmed before permanent abort at batch 2
    assert.deepEqual(executedIndices, [0, 1]);
    const resumed = loadAndValidateCheckpoint(cpPath, fingerprint)!;
    assert.equal(resumed.lastConfirmedBatch, 1);
    assert.equal(resumed.totalRetriesUsed, 1);

    // A changed batch size would shift batch indexes and is therefore rejected.
    await assert.rejects(
      () => runTableBatchesWithCheckpoint({
        db: "hikari-catalog-principal",
        table: "catalog_anime",
        statements: stmts,
        batchConfig: { batchSize: 2, maxStatementsPerBatch: 2, maxParamsPerBatch: 900, maxPayloadBytesPerBatch: 100_000 },
        checkpoint: resumed,
        checkpointPath: cpPath,
        reconcileBatch: async () => "not_committed",
        executeBatch: async () => undefined,
      }),
      /configuração ou conteúdo dos lotes mudou/,
    );

    // Resume must skip batches 0 and 1 and only execute 2 and 3
    const resumedIndices: number[] = [];
    const res = await runTableBatchesWithCheckpoint({
      db: "hikari-catalog-principal",
      table: "catalog_anime",
      statements: stmts,
      batchConfig: { batchSize: 3, maxStatementsPerBatch: 3, maxParamsPerBatch: 900, maxPayloadBytesPerBatch: 100_000 },
      budgetLimits: { maxEstimatedOps: 1000, maxRowsRead: 1000, maxRowsWritten: 1000, maxBatches: 100, maxRetries: 2 },
      checkpoint: resumed,
      checkpointPath: cpPath,
      sleep: async () => undefined,
      reconcileBatch: async () => "not_committed",
      executeBatch: async (_batch, idx) => {
        resumedIndices.push(idx);
      },
    });
    assert.deepEqual(resumedIndices, [2, 3]);
    assert.equal(res.skippedBatches, 2);
    assert.equal(res.executedBatches, 2);

    await assert.rejects(
      () => runTableBatchesWithCheckpoint({
        db: "hikari-catalog-principal",
        table: "catalog_anime",
        statements: stmts,
        batchConfig: { batchSize: 2, maxStatementsPerBatch: 2, maxParamsPerBatch: 900, maxPayloadBytesPerBatch: 100_000 },
        checkpoint: resumed,
        checkpointPath: cpPath,
        reconcileBatch: async () => "not_committed",
        executeBatch: async () => undefined,
      }),
      /plano da tabela concluída .* mudou/,
    );

    // Ambiguous outcomes (e.g. timeout/5xx) pause without blindly retrying a possibly committed write.
    const cpAmbiguous = createCheckpoint(fingerprint, "run-ambiguous");
    await assert.rejects(
      () => runTableBatchesWithCheckpoint({
        db: "hikari-catalog-principal",
        table: "catalog_anime",
        statements: stmts.slice(0, 1),
        checkpoint: cpAmbiguous,
        checkpointPath: join(root, "cp-ambiguous.json"),
        budgetLimits: { maxEstimatedOps: 1000, maxRowsRead: 1000, maxRowsWritten: 1000, maxBatches: 100, maxRetries: 3 },
        reconcileBatch: async () => "not_committed",
        executeBatch: async () => { throw new Error("HTTP 503 Service Unavailable"); },
      }),
      /503 Service Unavailable/,
    );
    assert.equal(cpAmbiguous.totalRetriesUsed, 0);
    assert.equal(cpAmbiguous.failedBatches[0]?.classification, "ambiguous");
    assert.equal(cpAmbiguous.state, "paused_ambiguous");
    await assert.rejects(
      () => runTableBatchesWithCheckpoint({
        db: "hikari-catalog-principal",
        table: "catalog_anime",
        statements: stmts.slice(0, 1),
        checkpoint: cpAmbiguous,
        checkpointPath: join(root, "cp-ambiguous.json"),
        budgetLimits: { maxEstimatedOps: 1000, maxRowsRead: 1000, maxRowsWritten: 1000, maxBatches: 100, maxRetries: 3 },
        reconcileBatch: async () => "unknown",
        executeBatch: async () => { throw new Error("This must never run before reconciliation"); },
      }),
      /Reconciliação inconclusiva/,
    );

    // Consecutive permanent failures survive process restarts and open the circuit breaker.
    const cpConsecutive = createCheckpoint(fingerprint, "run-consecutive");
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      await assert.rejects(
        () => runTableBatchesWithCheckpoint({
          db: "hikari-catalog-principal",
          table: "catalog_anime",
          statements: stmts.slice(0, 1),
          checkpoint: cpConsecutive,
          checkpointPath: join(root, "cp-consecutive.json"),
          budgetLimits: { maxEstimatedOps: 1000, maxRowsRead: 1000, maxRowsWritten: 1000, maxBatches: 100, maxRetries: 0 },
          reconcileBatch: async () => "not_committed",
          executeBatch: async () => { throw new Error("SQLITE_CONSTRAINT: repeated permanent failure"); },
        }),
        /repeated permanent failure/,
      );
      assert.equal(cpConsecutive.consecutiveFailures, attempt);
      assert.equal(cpConsecutive.state, "paused_error");
    }
    await assert.rejects(
      () => runTableBatchesWithCheckpoint({
        db: "hikari-catalog-principal",
        table: "catalog_anime",
        statements: stmts.slice(0, 1),
        checkpoint: cpConsecutive,
        checkpointPath: join(root, "cp-consecutive.json"),
        budgetLimits: { maxEstimatedOps: 1000, maxRowsRead: 1000, maxRowsWritten: 1000, maxBatches: 100, maxRetries: 0 },
        reconcileBatch: async () => "not_committed",
        executeBatch: async () => { throw new Error("SQLITE_CONSTRAINT: repeated permanent failure"); },
      }),
      CircuitBreakerOpenError,
    );
    assert.equal(cpConsecutive.consecutiveFailures, 3);
    assert.equal(cpConsecutive.state, "circuit_open");

    // Circuit breaker trips when maxBatches budget would be exceeded
    const cp2 = createCheckpoint(fingerprint, "run-2");
    await assert.rejects(
      () =>
        runTableBatchesWithCheckpoint({
          db: "hikari-catalog-principal",
          table: "catalog_anime",
          statements: stmts,
          batchConfig: { batchSize: 2, maxStatementsPerBatch: 2, maxParamsPerBatch: 900, maxPayloadBytesPerBatch: 100_000 },
          budgetLimits: { maxEstimatedOps: 1000, maxRowsRead: 1000, maxRowsWritten: 1000, maxBatches: 1, maxRetries: 0 },
          checkpoint: cp2,
          checkpointPath: join(root, "cp2.json"),
          sleep: async () => undefined,
          reconcileBatch: async () => "not_committed",
          executeBatch: async () => undefined,
        }),
      CircuitBreakerOpenError,
    );
    assert.equal(cp2.state, "circuit_open");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("7b. Reconciles a write-ahead batch marker after a remote commit before replay", async () => {
  const root = mkdtempSync(join(tmpdir(), "hikari-batch-reconcile-"));
  const checkpointPath = join(root, "checkpoint.json");
  const fingerprint = "f".repeat(64);
  const statement = { sql: "INSERT INTO catalog_anime (id, title) VALUES (?, ?)", args: ["kitsu-1", "Anime"] };
  const limits = {
    maxEstimatedOps: 1000,
    maxRowsRead: 1000,
    maxRowsWritten: 1000,
    maxBatches: 100,
    maxRetries: 2,
  };
  const config = {
    batchSize: 1,
    maxStatementsPerBatch: 1,
    maxParamsPerBatch: 900,
    maxPayloadBytesPerBatch: 100_000,
  };

  try {
    // Simulate the server committing, followed by a lost response/process interruption.
    const committedCheckpoint = createCheckpoint(fingerprint, "run-commit-before-checkpoint");
    let remoteCommitted = false;
    await assert.rejects(
      () => runTableBatchesWithCheckpoint({
        db: "hikari-catalog-principal",
        table: "catalog_anime",
        statements: [statement],
        batchConfig: config,
        budgetLimits: limits,
        checkpoint: committedCheckpoint,
        checkpointPath,
        reconcileBatch: async () => "unknown",
        executeBatch: async () => {
          remoteCommitted = true;
          throw new Error("HTTP 503 Service Unavailable");
        },
      }),
      /503 Service Unavailable/,
    );
    assert.equal(committedCheckpoint.lastConfirmedBatch, -1);
    assert.ok(committedCheckpoint.pendingBatch);
    assert.equal(committedCheckpoint.state, "paused_ambiguous");
    const persistedCommittedCheckpoint = loadAndValidateCheckpoint(checkpointPath, fingerprint)!;
    assert.ok(persistedCommittedCheckpoint.pendingBatch);

    let replayCalls = 0;
    const recovered = await runTableBatchesWithCheckpoint({
      db: "hikari-catalog-principal",
      table: "catalog_anime",
      statements: [statement],
      batchConfig: config,
      budgetLimits: limits,
      checkpoint: persistedCommittedCheckpoint,
      checkpointPath,
      reconcileBatch: async (_batch, pending) => {
        assert.equal(remoteCommitted, true);
        assert.equal(pending.batchId, persistedCommittedCheckpoint.pendingBatch?.batchId);
        return "committed";
      },
      executeBatch: async () => { replayCalls += 1; },
    });
    assert.equal(replayCalls, 0, "a confirmed remote batch must never be replayed");
    assert.equal(recovered.skippedBatches, 1);
    assert.equal(persistedCommittedCheckpoint.lastConfirmedBatch, -1, "table completion resets the per-table cursor");
    assert.equal(persistedCommittedCheckpoint.pendingBatch, null);
    assert.ok(persistedCommittedCheckpoint.completedTables.includes("hikari-catalog-principal:catalog_anime"));
    assert.equal(persistedCommittedCheckpoint.failedBatches[persistedCommittedCheckpoint.failedBatches.length - 1]?.resolution, "committed");

    // If reconciliation proves no remote commit happened, the same deterministic batch is safe to run.
    const notCommittedCheckpoint = createCheckpoint(fingerprint, "run-no-commit");
    await assert.rejects(
      () => runTableBatchesWithCheckpoint({
        db: "hikari-catalog-principal",
        table: "catalog_anime",
        statements: [statement],
        batchConfig: config,
        budgetLimits: limits,
        checkpoint: notCommittedCheckpoint,
        checkpointPath,
        reconcileBatch: async () => "unknown",
        executeBatch: async () => { throw new Error("HTTP 503 Service Unavailable"); },
      }),
      /503 Service Unavailable/,
    );
    const persistedNotCommittedCheckpoint = loadAndValidateCheckpoint(checkpointPath, fingerprint)!;
    assert.ok(persistedNotCommittedCheckpoint.pendingBatch);
    let safeReplayCalls = 0;
    await runTableBatchesWithCheckpoint({
      db: "hikari-catalog-principal",
      table: "catalog_anime",
      statements: [statement],
      batchConfig: config,
      budgetLimits: limits,
      checkpoint: persistedNotCommittedCheckpoint,
      checkpointPath,
      reconcileBatch: async () => "not_committed",
      executeBatch: async () => { safeReplayCalls += 1; },
    });
    assert.equal(safeReplayCalls, 1);
    assert.equal(persistedNotCommittedCheckpoint.pendingBatch, null);
    assert.equal(persistedNotCommittedCheckpoint.failedBatches[persistedNotCommittedCheckpoint.failedBatches.length - 1]?.resolution, "not_committed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("7c. Excludes only catalog-missing anime seasons/episodes from normalized staging and Public Read", async () => {
  const fx = createSyntheticArtifacts({
    mutateEpisodes: {
      seasons: [
        { animeId: "kitsu-1", number: 1, title: "Temporada 1", position: 0 },
        { animeId: "kitsu-2", number: 1, title: "Temporada 1", position: 0 },
        { animeId: "kitsu-51302", number: 1, title: "Orphan 51302", position: 0 },
        { animeId: "kitsu-51303", number: 1, title: "Orphan 51303", position: 0 },
        { animeId: "kitsu-51304", number: 1, title: "Orphan 51304", position: 0 },
      ],
      episodes: [
        { id: "kitsu-ep-1-100", animeId: "kitsu-1", seasonNumber: 1, number: 1, title: "Asteroid Blues", duration: "24 min", synopsis: null, published: 1, publishedAt: "1998-04-03" },
        { id: "kitsu-ep-1-101", animeId: "kitsu-1", seasonNumber: 1, number: 2, title: "Stray Dog Strut", duration: "24 min", synopsis: null, published: 1, publishedAt: "1998-04-10" },
        { id: "kitsu-ep-2-200", animeId: "kitsu-2", seasonNumber: 1, number: 1, title: "The $60 Billion Man", duration: "24 min", synopsis: null, published: 1, publishedAt: null },
        ...Array.from({ length: 33 }, (_, index) => ({
          id: `kitsu-ep-8351-${index + 1}`, animeId: "kitsu-51302", seasonNumber: 1, number: index + 1,
          title: `Excluded 51302 ep ${index + 1}`, duration: "24 min", synopsis: null, published: 1, publishedAt: null,
        })),
        { id: "kitsu-ep-51303-1", animeId: "kitsu-51303", seasonNumber: 1, number: 1, title: "Excluded 51303", duration: "24 min", synopsis: null, published: 1, publishedAt: null },
        { id: "kitsu-ep-51304-1", animeId: "kitsu-51304", seasonNumber: 1, number: 1, title: "Excluded 51304", duration: "24 min", synopsis: null, published: 1, publishedAt: null },
      ],
      rawKitsuEpisodes: [
        { animeId: "kitsu-1", kitsuEpisodeId: "100", resource: { id: "100", type: "episodes" } },
        { animeId: "kitsu-1", kitsuEpisodeId: "101", resource: { id: "101", type: "episodes" } },
        { animeId: "kitsu-2", kitsuEpisodeId: "200", resource: { id: "200", type: "episodes" } },
        { animeId: "kitsu-2", kitsuEpisodeId: "999", resource: { id: "999", type: "episodes" } },
        { animeId: "kitsu-51302", kitsuEpisodeId: "8351-1", resource: { id: "8351-1", type: "episodes" } },
        { animeId: "kitsu-51303", kitsuEpisodeId: "51303-1", resource: { id: "51303-1", type: "episodes" } },
        { animeId: "kitsu-51304", kitsuEpisodeId: "51304-1", resource: { id: "51304-1", type: "episodes" } },
      ],
    },
  });
  const workDir = join(fx.root, "work");
  try {
    const report = await prepareOfflineFourDbImport({
      catalogPath: fx.catalogZip,
      entitiesPath: fx.entitiesZip,
      episodesPath: fx.episodesZip,
      workDir,
      keepStagingDbs: true,
      strictExpectedCounts: false,
    });
    assert.equal(report.ok, true, report.integrityErrors.join("; "));
    assert.equal(report.counts.episodes.seasons, 2);
    assert.equal(report.counts.episodes.episodes, 3);
    assert.equal(report.counts.publicRead.publicEpisodeProjection, 3);
    assert.equal(report.counts.episodes.rawAuditKitsuEpisodes, 7, "raw Kitsu audit must retain all seven records");
    assert.deepEqual(report.anomalies.excludedCatalogMissingAnimeRecords, {
      animeIds: ["kitsu-51302", "kitsu-51303", "kitsu-51304"],
      seasons: 3,
      episodes: 35,
    });

    const episodesDb = createClient({ url: `file:${report.staging.episodesDbPath}` });
    const publicDb = createClient({ url: `file:${report.staging.publicReadDbPath}` });
    try {
      for (const animeId of ["kitsu-51302", "kitsu-51303", "kitsu-51304"]) {
        const seasons = await episodesDb.execute({ sql: 'SELECT COUNT(*) AS count FROM "catalog_season" WHERE "animeId" = ?', args: [animeId] });
        const episodes = await episodesDb.execute({ sql: 'SELECT COUNT(*) AS count FROM "catalog_episode" WHERE "animeId" = ?', args: [animeId] });
        const projections = await publicDb.execute({ sql: 'SELECT COUNT(*) AS count FROM "public_episode_projection" WHERE "anime_id" = ?', args: [animeId] });
        assert.equal(Number(seasons.rows[0]?.count), 0);
        assert.equal(Number(episodes.rows[0]?.count), 0);
        assert.equal(Number(projections.rows[0]?.count), 0);
      }
    } finally {
      await episodesDb.close();
      await publicDb.close();
    }
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("8. Mode 3 requires explicit authorization and retains budget/target guards", () => {
  assert.equal(REAL_EXECUTION_LOCKED_PENDING_AUDIT, true);

  // Missing everything
  assert.throws(() => assertRealExecutionAuthorized({ mode: "EXECUTE" }), OfflineExecutionBlockedError);

  // A fully valid authorization passes only with the exact four distinct destinations and bounded plan.
  const validSha = "a".repeat(64);
  const res = validateRealExecutionAuthorization({
    mode: "EXECUTE",
    confirm: true,
    confirmFourDbs: FOUR_DB_CONFIRMATION_TOKEN,
    explicitAuthorization: "ticket-123",
    unlockAuditLock: true,
    backupManifest: {
      verifiedAt: "2026-12-28T00:00:00.000Z",
      dbs: {
        "hikari-catalog-principal": { sha256: validSha, verified: true },
        "hikari-entities": { sha256: validSha, verified: true },
        "hikari-episodes": { sha256: validSha, verified: true },
        "hikari-public-read": { sha256: validSha, verified: true },
      },
    },
    approvedLimits: {
      maxEstimatedOps: 25_000_000,
      maxRowsRead: 50_000_000,
      maxRowsWritten: 7_000_000,
      maxBatches: 50_000,
      maxRetries: 3,
    },
    plan: {
      ok: true,
      executionApprovalEligible: true,
      missingExistingRowCountTables: [],
      totals: {
        estimatedTotalOpsWithLogicalBackup: 100,
        estimatedRowsRead: 10,
        estimatedRowsWritten: 20,
        estimatedIndexWriteAmplification: 5,
        estimatedTotalBatches: 2,
      },
    } as unknown as Parameters<typeof validateRealExecutionAuthorization>[0]["plan"],
    env: {
      TURSO_CATALOG_DATABASE_URL: "libsql://legacy.invalid",
      TURSO_CATALOG_PRIMARY_DATABASE_URL: "libsql://hikari-catalog-principal-org.turso.io",
    },
    targetUrls: {
      "hikari-catalog-principal": "libsql://hikari-catalog-principal-org.turso.io",
      "hikari-entities": "libsql://hikari-entities-org.turso.io",
      "hikari-episodes": "libsql://hikari-episodes-org.turso.io",
      "hikari-public-read": "libsql://hikari-public-read-org.turso.io",
    },
  });
  assert.equal(res.allowed, false);
  assert.equal(res.auditLockActive, true);
  assert.ok(res.blockers.some((blocker) => blocker.includes("Trava de auditoria em código")));
  assert.ok(res.passedChecks.includes("backupManifest=4/4_verified"));
  assert.ok(res.passedChecks.includes("approvedLimits=within_plan"));
  assert.ok(res.passedChecks.includes("fourDistinctTargetUrls"));

  // The guard must also resolve all four distinct destinations directly from env.
  const envOnlyUrls = validateRealExecutionAuthorization({
    mode: "EXECUTE",
    env: {
      TURSO_CATALOG_PRIMARY_DATABASE_URL: "libsql://hikari-catalog-principal-env.turso.io",
      TURSO_ENTITIES_DATABASE_URL: "libsql://hikari-entities-env.turso.io",
      TURSO_EPISODES_DATABASE_URL: "libsql://hikari-episodes-env.turso.io",
      TURSO_PUBLIC_READ_DATABASE_URL: "libsql://hikari-public-read-env.turso.io",
      TURSO_CATALOG_DATABASE_URL: "libsql://legacy-env.invalid",
    },
  });
  assert.ok(envOnlyUrls.passedChecks.includes("fourDistinctTargetUrls"));

  // Legacy URL collision caught
  const legacyRes = validateRealExecutionAuthorization({
    mode: "EXECUTE",
    env: {
      TURSO_CATALOG_DATABASE_URL: "https://hikari-catalog-principal-org.turso.io/",
      TURSO_CATALOG_PRIMARY_DATABASE_URL: "libsql://hikari-catalog-principal-org.turso.io",
    },
    targetUrls: {
      "hikari-catalog-principal": "libsql://hikari-catalog-principal-org.turso.io",
      "hikari-entities": "libsql://hikari-entities-org.turso.io",
      "hikari-episodes": "libsql://hikari-episodes-org.turso.io",
      "hikari-public-read": "libsql://hikari-public-read-org.turso.io",
    },
  });
  assert.ok(legacyRes.blockers.some((b) => b.includes("legado")));

  // Runtime config confirms hikari-catalog never falls back to legacy TURSO_CATALOG_DATABASE_URL
  const cfg = readTursoCatalogPrimaryConfig({
    TURSO_CATALOG_DATABASE_URL: "libsql://legacy-only.invalid",
    TURSO_CATALOG_AUTH_TOKEN: "legacy-token",
  });
  assert.equal(cfg.configured, false);
});

test("9. CLI runs prepare & dry-run offline and refuses --mode=execute", () => {
  const fx = createSyntheticArtifacts();
  const reportPath = join(fx.root, "prep.json");
  const planPath = join(fx.root, "plan.json");
  try {
    const prepOut = execFileSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "scripts/import-kitsu-offline-four-db.ts",
        "--mode=prepare",
        `--catalog=${fx.catalogZip}`,
        `--entities=${fx.entitiesZip}`,
        `--episodes=${fx.episodesZip}`,
        "--allow-custom-counts",
        `--report=${reportPath}`,
      ],
      { encoding: "utf8" },
    );
    const prepJson = JSON.parse(prepOut);
    assert.equal(prepJson.ok, true);
    assert.equal(prepJson.zeroTursoAccessConfirmed, true);
    assert.equal(prepJson.kitsuEpisodesRawAuditImported, false);
    assert.equal(JSON.parse(readFileSync(reportPath, "utf8")).ok, true);

    const planOut = execFileSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "scripts/import-kitsu-offline-four-db.ts",
        "--mode=dry-run",
        `--catalog=${fx.catalogZip}`,
        `--entities=${fx.entitiesZip}`,
        `--episodes=${fx.episodesZip}`,
        "--allow-custom-counts",
        `--work-dir=${join(fx.root, "cli-dry-run-staging")}`,
        "--keep-staging",
        `--plan=${planPath}`,
      ],
      { encoding: "utf8" },
    );
    const planJson = JSON.parse(planOut);
    assert.equal(planJson.ok, true);
    assert.equal(planJson.executionApprovalEligible, false, "Sem contagens atuais dos bancos, o plano não pode autorizar execução real");
    assert.ok(planJson.missingExistingRowCountTables.length > 0);
    assert.equal(planJson.zeroTursoAccessConfirmed, true);

    let failed = false;
    try {
      execFileSync(
        process.execPath,
        ["--import", "tsx", "scripts/import-kitsu-offline-four-db.ts", "--mode=execute"],
        { encoding: "utf8", stdio: "pipe" },
      );
    } catch {
      failed = true;
    }
    assert.equal(failed, true, "--mode=execute deve retornar erro e exit code != 0");
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

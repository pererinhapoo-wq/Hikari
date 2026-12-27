import assert from "node:assert/strict";
import test from "node:test";
import { createClient, type Client, type InStatement } from "@libsql/client/node";
import { KitsuApiClient } from "./kitsu-import/kitsu-client.server";
import {
  buildKitsuBatchHydratePath,
  buildKitsuSinceListPath,
  compareKitsuCursor,
  createKitsuIncrementalAdapter,
  isValidIsoTimestamp,
  KITSU_INCREMENTAL_API_CAPABILITIES,
  KitsuIncrementalPageError,
  KitsuUnsupportedQueryError,
  validateKitsuIncrementalQuery,
} from "./kitsu-import/incremental-adapter.server";
import {
  buildTaizenWindowCursor,
  computeNextTaizenWindow,
  createTaizenScheduleAdapter,
  normalizeAndDeduplicateTaizenItems,
  TAIZEN_MAX_RANGE_SECONDS,
} from "./taizen-schedule-adapter.server";
import {
  assertAllowedFourDbName,
  buildFourDbDryRunPlan,
  runKitsuIncrementalDryRun,
  runTaizenScheduleDryRun,
} from "./four-db-dry-run-planner.server";
import {
  buildFutureTursoCheckpointSqlContract,
  buildFutureTursoLockSqlContract,
  buildSyncCheckpointEntityKey,
  buildSyncLockEntityKey,
  createDryRunSyncStores,
  InMemoryCheckpointStore,
  InMemoryExclusiveSyncLock,
  inspectLockFromTursoSyncState,
  readCheckpointFromTursoSyncState,
} from "./sync-state-store.server";
import {
  DryRunMutationBlockedError,
  createReadOnlyClientProxy,
} from "./kitsu-import/importer.server";
import { runCatalogSyncCycle } from "./catalog-sync-coordinator.server";
import type { TaizenWeeklyScheduleItem } from "./taizen-calendar.server";

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/vnd.api+json",
      ...headers,
    },
  });
}

function makeKitsuAnimeResource(params: {
  id: string;
  title: string;
  updatedAt: string;
  malId?: number;
  anilistId?: number;
  genreName?: string;
  categoryTitle?: string;
  staffPersonId?: string;
  staffPersonName?: string;
  staffRole?: string;
  studioId?: string;
  studioName?: string;
  companyId?: string;
  companyName?: string;
  companyRole?: "producer" | "licensor" | "distributor";
}) {
  const included: Array<Record<string, unknown>> = [];
  const relationships: Record<string, { data: Array<{ id: string; type: string }> }> = {};

  if (params.genreName) {
    included.push({
      id: `g-${params.id}`,
      type: "genres",
      attributes: { name: params.genreName },
    });
    relationships.genres = { data: [{ id: `g-${params.id}`, type: "genres" }] };
  }
  if (params.categoryTitle) {
    included.push({
      id: `c-${params.id}`,
      type: "categories",
      attributes: { title: params.categoryTitle },
    });
    relationships.categories = { data: [{ id: `c-${params.id}`, type: "categories" }] };
  }
  const mappings: Array<{ id: string; type: string }> = [];
  if (params.malId) {
    included.push({
      id: `m-mal-${params.id}`,
      type: "mappings",
      attributes: { externalSite: "myanimelist/anime", externalId: String(params.malId) },
    });
    mappings.push({ id: `m-mal-${params.id}`, type: "mappings" });
  }
  if (params.anilistId) {
    included.push({
      id: `m-al-${params.id}`,
      type: "mappings",
      attributes: { externalSite: "anilist/anime", externalId: String(params.anilistId) },
    });
    mappings.push({ id: `m-al-${params.id}`, type: "mappings" });
  }
  if (mappings.length > 0) relationships.mappings = { data: mappings };

  if (params.staffPersonId && params.staffPersonName) {
    included.push({
      id: params.staffPersonId,
      type: "people",
      attributes: { name: params.staffPersonName },
    });
    included.push({
      id: `st-${params.id}-${params.staffPersonId}`,
      type: "mediaStaff",
      attributes: { role: params.staffRole ?? "Director" },
      relationships: {
        person: { data: { id: params.staffPersonId, type: "people" } },
      },
    });
    relationships.staff = {
      data: [{ id: `st-${params.id}-${params.staffPersonId}`, type: "mediaStaff" }],
    };
  }

  const prods: Array<{ id: string; type: string }> = [];
  if (params.studioId && params.studioName) {
    included.push({
      id: params.studioId,
      type: "producers",
      attributes: { name: params.studioName },
    });
    included.push({
      id: `ps-${params.id}-${params.studioId}`,
      type: "mediaProductions",
      attributes: { role: "studio" },
      relationships: {
        company: { data: { id: params.studioId, type: "producers" } },
      },
    });
    prods.push({ id: `ps-${params.id}-${params.studioId}`, type: "mediaProductions" });
  }
  if (params.companyId && params.companyName) {
    included.push({
      id: params.companyId,
      type: "producers",
      attributes: { name: params.companyName },
    });
    included.push({
      id: `pc-${params.id}-${params.companyId}`,
      type: "mediaProductions",
      attributes: { role: params.companyRole ?? "producer" },
      relationships: {
        company: { data: { id: params.companyId, type: "producers" } },
      },
    });
    prods.push({ id: `pc-${params.id}-${params.companyId}`, type: "mediaProductions" });
  }
  if (prods.length > 0) relationships.productions = { data: prods };

  return {
    resource: {
      id: params.id,
      type: "anime",
      attributes: {
        canonicalTitle: params.title,
        titles: { en_jp: params.title, en: params.title },
        synopsis: `Synopsis for ${params.title}`,
        subtype: "TV",
        status: "current",
        episodeCount: 12,
        startDate: "2026-04-01",
        averageRating: "82.5",
        userCount: 12000,
        updatedAt: params.updatedAt,
      },
      relationships,
    },
    included,
  };
}

function createWriteSpyClient(inner: Client) {
  const executedSql: string[] = [];
  const writeAttempts: string[] = [];
  const spy = {
    get closed() {
      return inner.closed;
    },
    get protocol() {
      return inner.protocol;
    },
    execute: async (stmt: InStatement) => {
      const sql = typeof stmt === "string" ? stmt : stmt.sql;
      executedSql.push(sql);
      if (/\b(?:INSERT|UPDATE|DELETE|REPLACE|ALTER|DROP|CREATE|TRUNCATE|VACUUM|MERGE)\b/i.test(sql)) {
        writeAttempts.push(sql);
      }
      return inner.execute(stmt);
    },
    batch: async (stmts: InStatement[]) => {
      writeAttempts.push("BATCH");
      return inner.batch(stmts);
    },
    executeMultiple: async (sql: string) => {
      writeAttempts.push(`EXECUTE_MULTIPLE:${sql}`);
      return inner.executeMultiple(sql);
    },
    transaction: async () => {
      writeAttempts.push("TRANSACTION");
      return inner.transaction("write");
    },
    migrate: async () => {
      writeAttempts.push("MIGRATE");
      return [];
    },
    sync: async () => {
      writeAttempts.push("SYNC");
      return { frame_no: 0, frames_synced: 0 };
    },
    reconnect: () => inner.reconnect(),
    close: () => inner.close(),
  } as unknown as Client;

  return { spy, executedSql, writeAttempts };
}

function makeTaizenItem(params: {
  kitsuId: number;
  episode: number;
  airingAt: number;
  taizenId?: number;
  title?: string;
}): TaizenWeeklyScheduleItem {
  const tId = params.taizenId ?? params.kitsuId + 1000;
  return {
    id: tId * 10000 + params.episode,
    airingAt: params.airingAt,
    episode: params.episode,
    media: {
      id: tId,
      animeId: `kitsu-${params.kitsuId}`,
      title: {
        romaji: params.title ?? `Anime ${params.kitsuId}`,
        english: params.title ?? `Anime ${params.kitsuId}`,
        native: "",
      },
      coverImage: { large: "", medium: "", extraLarge: "" },
      bannerImage: "",
      genres: [],
      format: "TV",
      status: "RELEASING",
    },
  };
}

test("Kitsu API capability validation rejects filter[updatedAt], filter[since]+include, invalid dates, and oversize limits", () => {
  assert.equal(KITSU_INCREMENTAL_API_CAPABILITIES.filterUpdatedAtSupported, false);
  assert.equal(KITSU_INCREMENTAL_API_CAPABILITIES.filterSinceSupported, true);
  assert.equal(KITSU_INCREMENTAL_API_CAPABILITIES.filterSinceAllowsInclude, false);
  assert.equal(KITSU_INCREMENTAL_API_CAPABILITIES.keysetCursorFilterSupported, false);
  assert.equal(KITSU_INCREMENTAL_API_CAPABILITIES.episodesFilterSinceSupported, false);

  assert.throws(
    () =>
      validateKitsuIncrementalQuery({
        filter: { updatedAt: "2026-12-01T00:00:00.000Z" },
        pageLimit: 20,
      }),
    KitsuUnsupportedQueryError,
  );
  assert.throws(
    () =>
      validateKitsuIncrementalQuery({
        filter: { updated_at: "2026-12-01T00:00:00.000Z" },
        pageLimit: 20,
      }),
    KitsuUnsupportedQueryError,
  );
  assert.throws(
    () =>
      validateKitsuIncrementalQuery({
        filter: { since: "not-a-date" },
        pageLimit: 20,
      }),
    KitsuUnsupportedQueryError,
  );
  assert.throws(
    () =>
      validateKitsuIncrementalQuery({
        filter: { since: "2026-12-01T00:00:00.000Z" },
        include: ["categories", "genres", "mappings"],
        pageLimit: 20,
      }),
    KitsuUnsupportedQueryError,
  );
  assert.throws(
    () =>
      validateKitsuIncrementalQuery({
        filter: { since: "2026-12-01T00:00:00.000Z" },
        pageLimit: 21,
      }),
    KitsuUnsupportedQueryError,
  );
  assert.throws(
    () =>
      validateKitsuIncrementalQuery({
        filter: { since: "2026-12-01T00:00:00.000Z" },
        sort: "popularityRank",
        pageLimit: 10,
      }),
    KitsuUnsupportedQueryError,
  );

  assert.equal(isValidIsoTimestamp("2026-12-27T20:14:45.258Z"), true);
  assert.equal(isValidIsoTimestamp("2026-12-27"), false);

  const listPath = buildKitsuSinceListPath({
    sinceIso: "2026-12-27T20:00:00.000Z",
    limit: 2,
    offset: 0,
  });
  assert.ok(listPath.includes("filter%5Bsince%5D="));
  assert.ok(!listPath.includes("include="));

  const batchPath = buildKitsuBatchHydratePath({ kitsuIds: [10, 2, 2] });
  assert.ok(batchPath.includes("filter%5Bid%5D=2%2C10"));
  assert.ok(batchPath.includes("include="));
});

test("compareKitsuCursor orders by updatedAt ascending then numeric ID (2 before 10)", () => {
  assert.equal(
    compareKitsuCursor(
      { updatedAt: "2026-12-01T00:00:00.000Z", id: "2" },
      { updatedAt: "2026-12-01T00:00:00.000Z", id: "10" },
    ),
    -1,
  );
  assert.equal(
    compareKitsuCursor(
      { updatedAt: "2026-12-01T00:00:00.000Z", id: "10" },
      { updatedAt: "2026-12-01T00:00:00.001Z", id: "1" },
    ),
    -1,
  );
  assert.equal(
    compareKitsuCursor(
      { updatedAt: "2026-12-01T00:00:00.000Z", id: "10" },
      { updatedAt: "2026-12-01T00:00:00.000Z", id: "10" },
    ),
    0,
  );
});

test("Kitsu adapter blocks automatic full-catalog scan without cursor or initialSinceIso", async () => {
  const fetchCalled = { count: 0 };
  const client = new KitsuApiClient({
    minDelayMs: 0,
    fetchImpl: async () => {
      fetchCalled.count += 1;
      return jsonResponse({ data: [], links: { next: null } });
    },
  });

  await assert.rejects(
    runKitsuIncrementalDryRun({ kitsuClient: client }),
    KitsuIncrementalPageError,
  );
  assert.equal(fetchCalled.count, 0);
});

test("Kitsu adapter paginates with links.next, deduplicates, uses batch filter[id] (zero per-anime calls), and stays DRY-RUN", async () => {
  const urlsRequested: string[] = [];
  const a1 = makeKitsuAnimeResource({
    id: "2",
    title: "Show Two",
    updatedAt: "2026-12-27T10:00:00.000Z",
    malId: 202,
    genreName: "Action",
    staffPersonId: "70",
    staffPersonName: "Director A",
    studioId: "50",
    studioName: "Studio Alpha",
  });
  const a2 = makeKitsuAnimeResource({
    id: "10",
    title: "Show Ten",
    updatedAt: "2026-12-27T10:05:00.000Z",
    anilistId: 1010,
    categoryTitle: "Sci-Fi",
    companyId: "90",
    companyName: "Producer Beta",
    companyRole: "producer",
  });

  const client = new KitsuApiClient({
    minDelayMs: 0,
    fetchImpl: async (input) => {
      const url = String(input);
      urlsRequested.push(url);

      if (url.includes("filter%5Bsince%5D=")) {
        if (url.includes("page%5Boffset%5D=0")) {
          // Includes duplicate of ID 2 in page 1
          return jsonResponse({
            data: [a1.resource, a1.resource],
            meta: { count: 3 },
            links: { next: "https://kitsu.io/api/edge/anime?page[offset]=2" },
          });
        }
        return jsonResponse({
          data: [a2.resource],
          meta: { count: 3 },
          links: { next: null },
        });
      }

      if (url.includes("filter%5Bid%5D=2")) {
        return jsonResponse({
          data: [a1.resource],
          included: a1.included,
          links: { next: null },
        });
      }
      if (url.includes("filter%5Bid%5D=10")) {
        return jsonResponse({
          data: [a2.resource],
          included: a2.included,
          links: { next: null },
        });
      }

      return jsonResponse({ errors: [{ title: "Unexpected URL" }] }, 400);
    },
  });

  const result = await runKitsuIncrementalDryRun({
    kitsuClient: client,
    initialSinceIso: "2026-12-27T09:00:00.000Z",
    pageSize: 2,
    maxPages: 2,
    includeEntities: true,
    snapshot: {},
  });

  assert.equal(result.mode, "DRY_RUN");
  assert.equal(result.writesExecuted, 0);
  assert.equal(result.checkpointsSaved, 0);
  assert.equal(result.locksMutated, 0);
  assert.equal(result.cycleReport.pagesFetched, 2);
  assert.equal(result.cycleReport.checkpointAdvanced, false);
  assert.equal(result.adapterStats.perAnimeRequests, 0);
  assert.equal(result.adapterStats.listRequests, 2);
  assert.equal(result.adapterStats.batchHydrationRequests, 2);
  assert.equal(result.adapterStats.duplicatesRemoved, 1);
  assert.ok(!urlsRequested.some((u) => /\/anime\/\d+/.test(u)), "No per-anime endpoint calls allowed");

  assert.equal(result.plan.byDatabase["hikari-catalog-principal"].catalog_anime.inserts, 2);
  assert.equal(result.plan.byDatabase["hikari-entities"].catalog_person.inserts, 1);
  assert.equal(result.plan.byDatabase["hikari-entities"].catalog_studio.inserts, 1);
  assert.equal(result.plan.byDatabase["hikari-entities"].catalog_company.inserts, 1);
  assert.equal(result.plan.byDatabase["hikari-public-read"].public_anime_projection.inserts, 2);
  assert.equal(result.plan.projectionPreview.forbiddenColumnsExposed.length, 0);
});

test("Kitsu adapter detects non-advancing same-timestamp saturation and incomplete/truncated pages", async () => {
  const saturatedClient = new KitsuApiClient({
    minDelayMs: 0,
    fetchImpl: async () =>
      jsonResponse({
        data: [
          makeKitsuAnimeResource({
            id: "1",
            title: "Same Ts 1",
            updatedAt: "2026-12-27T18:00:08.742Z",
          }).resource,
          makeKitsuAnimeResource({
            id: "2",
            title: "Same Ts 2",
            updatedAt: "2026-12-27T18:00:08.742Z",
          }).resource,
        ],
        links: { next: "https://kitsu.io/api/edge/anime?page[offset]=2" },
      }),
  });

  const bundle = createKitsuIncrementalAdapter({
    kitsuClient: saturatedClient,
    overlapMs: 0,
  });

  await assert.rejects(
    runCatalogSyncCycle({
      adapter: bundle.adapter,
      checkpoints: {
        async load() {
          return { updatedAt: "2026-12-27T18:00:08.742Z", id: "10" };
        },
        async save() {
          throw new Error("checkpoint must never save");
        },
      },
      writer: {
        async applyBatch() {
          throw new Error("writer must never run");
        },
      },
      lock: new InMemoryExclusiveSyncLock(),
      mode: "dry-run",
      pageSize: 2,
      maxPages: 1,
    }),
    /não avançou o cursor/,
  );
  assert.equal(bundle.getStats().tieBlockSaturationDetected, true);

  // Full page (20 items) without links.next key must be rejected as incomplete!
  const truncatedClient = new KitsuApiClient({
    minDelayMs: 0,
    fetchImpl: async () =>
      jsonResponse({
        data: Array.from({ length: 20 }, (_, i) =>
          makeKitsuAnimeResource({
            id: String(i + 1),
            title: `Show ${i + 1}`,
            updatedAt: "2026-12-27T19:00:00.000Z",
          }).resource,
        ),
        // Intentionally omitting links.next!
      }),
  });

  await assert.rejects(
    runKitsuIncrementalDryRun({
      kitsuClient: truncatedClient,
      initialSinceIso: "2026-12-27T18:00:00.000Z",
      pageSize: 20,
    }),
    /incompleta\/truncada/,
  );

  // Missing updatedAt attribute must fail and refuse checkpoint advance
  const missingUpdatedAtClient = new KitsuApiClient({
    minDelayMs: 0,
    fetchImpl: async () =>
      jsonResponse({
        data: [{ id: "5", type: "anime", attributes: { canonicalTitle: "No UpdatedAt" } }],
        links: { next: null },
      }),
  });

  await assert.rejects(
    runKitsuIncrementalDryRun({
      kitsuClient: missingUpdatedAtClient,
      initialSinceIso: "2026-12-27T18:00:00.000Z",
      pageSize: 5,
    }),
    /sem updatedAt válido/,
  );
});

test("KitsuApiClient retries 429/503 with backoff and Retry-After, and fails fast on 400", async () => {
  const sleepCalls: number[] = [];
  let attempts = 0;

  const recoveringClient = new KitsuApiClient({
    minDelayMs: 0,
    maxRetries: 3,
    baseBackoffMs: 100,
    sleepImpl: async (ms) => {
      sleepCalls.push(ms);
    },
    fetchImpl: async () => {
      attempts += 1;
      if (attempts === 1) {
        return jsonResponse({ errors: [{ status: "429" }] }, 429, { "retry-after": "1" });
      }
      if (attempts === 2) {
        return jsonResponse({ errors: [{ status: "503" }] }, 503);
      }
      return jsonResponse({ data: [], links: { next: null } }, 200);
    },
  });

  const ok = await recoveringClient.fetchAnimePage(
    buildKitsuSinceListPath({ sinceIso: "2026-12-27T18:00:00.000Z", limit: 2, offset: 0 }),
  );
  assert.equal(ok.items.length, 0);
  assert.equal(attempts, 3);
  assert.deepEqual(sleepCalls, [1000, 200]); // Retry-After 1s, then 100 * 2^1 = 200ms
  assert.equal(recoveringClient.getStats().recoveredFailures, 1);

  let badAttempts = 0;
  const badRequestClient = new KitsuApiClient({
    minDelayMs: 0,
    maxRetries: 3,
    sleepImpl: async () => {},
    fetchImpl: async () => {
      badAttempts += 1;
      return jsonResponse({ errors: [{ detail: "updated_at is not allowed." }] }, 400);
    },
  });

  await assert.rejects(
    badRequestClient.fetchAnimePage("/anime?filter[updatedAt]=2026-01-01"),
    /HTTP 400/,
  );
  assert.equal(badAttempts, 1);
});

test("Taizen adapter enforces date limits, applies overlap, deduplicates conflicts, detects reschedules/removals, and rejects Kitsu cursor", async () => {
  const baseSec = Math.floor(Date.parse("2026-12-20T00:00:00.000Z") / 1000);
  const windowSec = 7 * 86400;
  const overlapSec = 2 * 86400;

  // Rejects > 31 days window
  assert.throws(
    () =>
      computeNextTaizenWindow({
        cursor: null,
        initialStartSec: baseSec,
        windowSeconds: TAIZEN_MAX_RANGE_SECONDS + 1,
        overlapSeconds: 0,
      }),
    /inválido/,
  );

  // Rejects mixing Kitsu cursor into Taizen
  assert.throws(
    () =>
      computeNextTaizenWindow({
        cursor: { updatedAt: "2026-12-20T00:00:00.000Z", id: "123" },
        initialStartSec: baseSec,
        windowSeconds: windowSec,
        overlapSeconds: overlapSec,
      }),
    /Não misture o cursor do Kitsu/,
  );

  const prevWindowCursor = buildTaizenWindowCursor({
    fromSec: baseSec,
    toSec: baseSec + windowSec,
    overlapAppliedSec: 0,
  });
  const nextWindow = computeNextTaizenWindow({
    cursor: prevWindowCursor,
    initialStartSec: baseSec,
    windowSeconds: windowSec,
    overlapSeconds: overlapSec,
  });
  assert.equal(nextWindow.fromSec, baseSec + windowSec - overlapSec);
  assert.equal(nextWindow.overlapAppliedSec, overlapSec);

  // Deduplication + time conflict
  const deduped = normalizeAndDeduplicateTaizenItems([
    makeTaizenItem({ kitsuId: 10, episode: 3, airingAt: nextWindow.fromSec + 3600 }),
    makeTaizenItem({ kitsuId: 10, episode: 3, airingAt: nextWindow.fromSec + 3600 }), // exact dup
    makeTaizenItem({ kitsuId: 10, episode: 4, airingAt: nextWindow.fromSec + 7200 }),
    makeTaizenItem({ kitsuId: 10, episode: 4, airingAt: nextWindow.fromSec + 10800 }), // time conflict
  ]);
  assert.equal(deduped.items.length, 2);
  assert.equal(deduped.duplicatesRemoved, 2);
  assert.equal(deduped.items.find((i) => i.episodeNumber === 4)?.airingAt, nextWindow.fromSec + 10800);
  assert.ok(deduped.anomalies.some((a) => a.code === "duplicate_episode_exact"));
  assert.ok(deduped.anomalies.some((a) => a.code === "duplicate_episode_time_conflict"));

  // Full dry-run detecting insert, rescheduled, unchanged, and removed
  let receivedEnrichImages: boolean | undefined;
  const result = await runTaizenScheduleDryRun({
    initialCursor: prevWindowCursor,
    windowSeconds: windowSec,
    overlapSeconds: overlapSec,
    fetchScheduleFn: async (_from, _to, opts) => {
      receivedEnrichImages = opts?.enrichImages;
      return [
        // Insert (ep 5)
        makeTaizenItem({ kitsuId: 10, episode: 5, airingAt: nextWindow.fromSec + 5000 }),
        // Rescheduled (ep 3 moved +3600s)
        makeTaizenItem({ kitsuId: 10, episode: 3, airingAt: nextWindow.fromSec + 7200 }),
        // Unchanged (ep 2 same timestamp)
        makeTaizenItem({ kitsuId: 10, episode: 2, airingAt: nextWindow.fromSec + 1000 }),
      ];
    },
    snapshot: {
      catalogAnime: [
        { id: "kitsu-10", title: "Anime 10", kitsuId: 10, malId: null, anilistId: null },
      ],
      episodes: [
        {
          id: "kitsu-ep-10-2",
          animeId: "kitsu-10",
          seasonNumber: 1,
          number: 2,
          published: 1,
          publishedAt: new Date((nextWindow.fromSec + 1000) * 1000).toISOString(),
          videoUrl: "https://player.hikari/10-2",
          audio: "sub",
        },
        {
          id: "kitsu-ep-10-3",
          animeId: "kitsu-10",
          seasonNumber: 1,
          number: 3,
          published: 1,
          publishedAt: new Date((nextWindow.fromSec + 3600) * 1000).toISOString(),
          videoUrl: "https://player.hikari/10-3",
          audio: "dub",
        },
        {
          // Inside [nextWindow.fromSec, nextWindow.toSec] but missing from Taizen -> removed!
          id: "kitsu-ep-10-99",
          animeId: "kitsu-10",
          seasonNumber: 1,
          number: 99,
          published: 1,
          publishedAt: new Date((nextWindow.fromSec + 9000) * 1000).toISOString(),
        },
      ],
    },
  });

  assert.equal(receivedEnrichImages, false);
  assert.equal(result.mode, "DRY_RUN");
  assert.equal(result.writesExecuted, 0);
  assert.equal(result.adapterStats.insertedCount, 1);
  assert.equal(result.adapterStats.rescheduledCount, 1);
  assert.equal(result.adapterStats.unchangedCount, 1);
  assert.equal(result.adapterStats.removedCount, 1);
  assert.equal(result.plan.removedFromSchedule[0]?.canonicalEpisodeId, "kitsu-ep-10-99");
  assert.equal(result.plan.byDatabase["hikari-catalog-principal"].catalog_anime.inserts, 0);
  assert.equal(result.plan.byDatabase["hikari-catalog-principal"].catalog_anime.updates, 0);
  assert.equal(result.plan.byDatabase["hikari-entities"].catalog_person.inserts, 0);
  assert.equal(result.plan.byDatabase["hikari-episodes"].catalog_episode.inserts, 1);
  assert.equal(result.plan.byDatabase["hikari-episodes"].catalog_episode.updates, 1);
  assert.equal(result.plan.byDatabase["hikari-episodes"].catalog_episode.removalsDetected, 1);
  assert.ok(
    result.plan.preservedHikariFields.some(
      (f) => f.recordId === "kitsu-ep-10-3" && f.fields.includes("videoUrl") && f.fields.includes("audio"),
    ),
  );
  assert.equal(result.plan.projectionPreview.forbiddenColumnsExposed.length, 0);
});

test("Four-DB planner rejects forbidden databases and detects identifier conflicts, studio collisions, unmatched refs, and preserves Hikari fields", async () => {
  assert.equal(assertAllowedFourDbName("hikari-catalog-principal"), "hikari-catalog-principal");
  assert.equal(assertAllowedFourDbName("hikari-entities"), "hikari-entities");
  assert.equal(assertAllowedFourDbName("hikari-episodes"), "hikari-episodes");
  assert.equal(assertAllowedFourDbName("hikari-public-read"), "hikari-public-read");
  assert.throws(() => assertAllowedFourDbName("hikari-staging"), /proibido/);
  assert.throws(() => assertAllowedFourDbName("hikari-catalog"), /proibido/);
  assert.throws(() => assertAllowedFourDbName("neon"), /proibido/);
  assert.throws(() => assertAllowedFourDbName("core2"), /proibido/);
  assert.throws(() => assertAllowedFourDbName("hikari-fifth-db"), /quinto banco/);

  const plan = await buildFourDbDryRunPlan({
    kitsuRecords: [
      {
        kitsuId: 50,
        canonicalId: "kitsu-50",
        updatedAt: "2026-12-27T12:00:00.000Z",
        catalog: {
          anime: {
            id: "kitsu-50",
            title: "Conflict Show",
            anilistId: 999,
            malId: 888,
            kitsuId: 50,
            titleRomaji: "Conflict Show",
            titleEnglish: null,
            titleNative: null,
            cover: null,
            banner: null,
            synopsis: null,
            format: "TV",
            status: "RELEASING",
            episodesCount: 12,
            year: 2026,
            season: "FALL",
            genres: ["Action"],
            trailerId: null,
            title_norm: "conflict show",
            search_blob: "conflict show",
            hidden: 0,
            score: 80,
            popularity: 1000,
            trending: null,
            country_of_origin: null,
          },
          aliases: [],
          idAliases: [],
        },
        entities: {
          characters: [],
          animeCharacters: [],
          people: [],
          voiceActors: [],
          studios: [],
          animeStudios: [],
          companies: [],
          animeCompanies: [],
          staff: [],
        },
        episodes: { seasons: [], episodes: [] },
        warnings: [],
      },
      {
        kitsuId: 60,
        canonicalId: "kitsu-60",
        updatedAt: "2026-12-27T12:00:00.000Z",
        catalog: {
          anime: {
            id: "kitsu-60",
            title: "Valid Show",
            anilistId: 600,
            malId: 601,
            kitsuId: 60,
            titleRomaji: "Valid Show",
            titleEnglish: null,
            titleNative: null,
            cover: "https://media.kitsu.app/60.jpg",
            banner: null,
            synopsis: "New synopsis",
            format: "TV",
            status: "RELEASING",
            episodesCount: 24,
            year: 2026,
            season: "FALL",
            genres: ["Drama"],
            trailerId: null,
            title_norm: "valid show",
            search_blob: "valid show",
            hidden: 0,
            score: 85,
            popularity: 5000,
            trending: null,
            country_of_origin: null,
          },
          aliases: [],
          idAliases: [],
        },
        entities: {
          characters: [],
          animeCharacters: [],
          people: [],
          voiceActors: [],
          studios: [
            {
              id: "kitsu-studio-999",
              name: "MAPPA",
              logoUrl: null,
              establishedYear: null,
              description: null,
            },
          ],
          animeStudios: [{ animeId: "kitsu-60", studioId: "kitsu-studio-999", isMain: 1 }],
          companies: [],
          animeCompanies: [],
          staff: [{ animeId: "kitsu-60", personId: "kitsu-person-missing", role: "Director" }],
        },
        episodes: { seasons: [], episodes: [] },
        warnings: [],
      },
    ],
    snapshot: {
      catalogAnime: [
        // Colliding MAL ID on another anime
        { id: "kitsu-999", title: "Other", kitsuId: 999, malId: 888, anilistId: null },
        // Existing anime 60 with Hikari-owned country_of_origin and trending
        {
          id: "kitsu-60",
          title: "Valid Show",
          kitsuId: 60,
          malId: null,
          anilistId: null,
          cover: null,
          synopsis: null,
          format: "TV",
          status: "RELEASING",
          episodesCount: 24,
          year: 2026,
          season: "FALL",
          genres: ["Drama"],
          score: 85,
          popularity: 5000,
          trending: 99,
          hidden: 0,
          country_of_origin: "JP",
        },
      ],
      studios: [{ id: "kitsu-studio-1", name: "MAPPA" }],
      episodeSources: [
        { id: "src-orphan", episode_id: "kitsu-ep-60-999", status: "active", direct_url: "https://cdn/1.m3u8" },
      ],
    },
  });

  assert.equal(plan.mode, "DRY_RUN");
  assert.equal(plan.writesExecuted, 0);
  assert.ok(plan.conflicts.some((c) => c.code === "mal_id_collision"));
  assert.ok(plan.conflicts.some((c) => c.code === "studio_name_id_collision"));
  assert.ok(plan.unmatchedReferences.some((u) => u.referencedId === "kitsu-person-missing"));
  assert.ok(plan.unmatchedReferences.some((u) => u.table === "episode_sources"));
  assert.equal(plan.byDatabase["hikari-catalog-principal"].catalog_anime.conflicts, 1);
  assert.equal(plan.byDatabase["hikari-catalog-principal"].catalog_anime.updates, 1);
  assert.ok(
    plan.preservedHikariFields.some(
      (f) => f.recordId === "kitsu-60" && f.fields.includes("country_of_origin") && f.fields.includes("trending"),
    ),
  );
  assert.equal(plan.byDatabase["hikari-episodes"].episode_sources_preserved, 1);
});

test("DRY-RUN executes zero SQL writes across real :memory: SQLite clients (including error paths) and integrates planPublicReadReconcile", async () => {
  const catRaw = createClient({ url: ":memory:" });
  const entRaw = createClient({ url: ":memory:" });
  const epRaw = createClient({ url: ":memory:" });
  const pubRaw = createClient({ url: ":memory:" });

  try {
    // Minimal fixture schemas matching existing tables
    await catRaw.executeMultiple(`
      CREATE TABLE "_turso_migrations" ("version" INTEGER PRIMARY KEY, "name" TEXT);
      INSERT INTO "_turso_migrations" VALUES (1,'v1'),(2,'v2'),(3,'v3'),(4,'v4'),(5,'v5');
      CREATE TABLE "catalog_anime" (
        "id" TEXT PRIMARY KEY, "title" TEXT NOT NULL, "titleRomaji" TEXT, "titleEnglish" TEXT, "titleNative" TEXT,
        "kitsuId" INTEGER, "malId" INTEGER, "anilistId" INTEGER, "cover" TEXT, "banner" TEXT, "synopsis" TEXT,
        "format" TEXT, "status" TEXT, "episodesCount" INTEGER, "year" INTEGER, "season" TEXT, "genres" TEXT,
        "trailerId" TEXT, "score" REAL, "popularity" INTEGER, "trending" INTEGER, "hidden" INTEGER DEFAULT 0,
        "country_of_origin" TEXT, "archived_at" TEXT, "duplicate_of_id" TEXT, "updatedAt" TEXT
      );
      CREATE TABLE "anime_alias" ("anime_id" TEXT, "alias_norm" TEXT, "alias" TEXT, PRIMARY KEY("anime_id","alias_norm"));
      CREATE TABLE "catalog_anime_id_alias" (
        "old_id" TEXT PRIMARY KEY, "current_id" TEXT, "anilist_id" INTEGER, "mal_id" INTEGER, "kitsu_id" INTEGER,
        "title_norm" TEXT, "format" TEXT, "year" INTEGER, "is_dubbed" INTEGER DEFAULT 0
      );
      CREATE TABLE "catalog_anime_fts" ("anime_id" TEXT, "combined_text" TEXT);
      CREATE TABLE "turso_sync_state" ("entity" TEXT PRIMARY KEY, "cursor_ts" TEXT, "cursor_id" TEXT, "status" TEXT, "updated_at" TEXT);
      INSERT INTO "catalog_anime" ("id","title","kitsuId","genres","hidden") VALUES ('kitsu-1','Cowboy Bebop',1,'["Action"]',0);
      INSERT INTO "turso_sync_state" VALUES ('sync:kitsu:anime','2026-12-27T08:00:00.000Z','1','idle','2026-12-27T08:00:00.000Z');
      INSERT INTO "turso_sync_state" VALUES ('sync-lock:kitsu:anime','2099-01-01T00:00:00.000Z','proc-a','locked','2026-12-27T08:00:00.000Z');
    `);

    await entRaw.executeMultiple(`
      CREATE TABLE "catalog_character" ("id" TEXT PRIMARY KEY, "name" TEXT, "nativeName" TEXT, "imageUrl" TEXT, "description" TEXT);
      CREATE TABLE "catalog_person" ("id" TEXT PRIMARY KEY, "name" TEXT, "nativeName" TEXT, "imageUrl" TEXT, "biography" TEXT);
      CREATE TABLE "catalog_studio" ("id" TEXT PRIMARY KEY, "name" TEXT UNIQUE);
      CREATE TABLE "catalog_company" ("id" TEXT PRIMARY KEY, "name" TEXT UNIQUE);
      CREATE TABLE "anime_character" ("animeId" TEXT, "characterId" TEXT, "role" TEXT);
      CREATE TABLE "character_voice_actor" ("animeId" TEXT, "characterId" TEXT, "personId" TEXT, "language" TEXT);
      CREATE TABLE "anime_studio" ("animeId" TEXT, "studioId" TEXT, "isMain" INTEGER);
      CREATE TABLE "anime_company" ("animeId" TEXT, "companyId" TEXT, "role" TEXT);
      CREATE TABLE "anime_staff" ("animeId" TEXT, "personId" TEXT, "role" TEXT);
    `);

    await epRaw.executeMultiple(`
      CREATE TABLE "_turso_migrations" ("version" INTEGER PRIMARY KEY, "name" TEXT);
      INSERT INTO "_turso_migrations" VALUES (1,'v1'),(2,'v2'),(3,'v3');
      CREATE TABLE "catalog_season" ("animeId" TEXT, "number" INTEGER, "title" TEXT);
      CREATE TABLE "catalog_episode" (
        "id" TEXT PRIMARY KEY, "animeId" TEXT, "seasonNumber" INTEGER, "number" INTEGER, "title" TEXT, "duration" TEXT,
        "synopsis" TEXT, "audio" TEXT, "published" INTEGER, "publishedAt" TEXT, "createdAt" TEXT, "updatedAt" TEXT,
        "badge_lancamento" INTEGER DEFAULT 0, "badge_novo" INTEGER DEFAULT 0, "badge_final" INTEGER DEFAULT 0,
        "videoUrl" TEXT, "videoUrl2" TEXT, "videoUrl3" TEXT, "videoUrl4" TEXT, "videoUrl5" TEXT,
        "opening_start_seconds" INTEGER, "opening_end_seconds" INTEGER
      );
      CREATE TABLE "episode_sources" ("id" TEXT PRIMARY KEY, "episode_id" TEXT, "status" TEXT, "direct_url" TEXT, "url_path" TEXT, "page_url" TEXT);
      INSERT INTO "catalog_episode" ("id","animeId","seasonNumber","number","title","published","publishedAt","videoUrl")
        VALUES ('kitsu-ep-1-1','kitsu-1',1,1,'Asteroid Blues',1,'2026-12-27T08:00:00.000Z','https://cdn.hikari/1.m3u8');
    `);

    await pubRaw.executeMultiple(`
      CREATE TABLE "_turso_migrations" ("version" INTEGER PRIMARY KEY, "name" TEXT);
      INSERT INTO "_turso_migrations" VALUES (1,'v1');
      CREATE TABLE "public_anime_projection" (
        "anime_id" TEXT PRIMARY KEY, "title" TEXT, "title_romaji" TEXT, "title_english" TEXT, "title_native" TEXT,
        "cover" TEXT, "banner" TEXT, "synopsis" TEXT, "format" TEXT, "status" TEXT, "episodes_count" INTEGER,
        "year" INTEGER, "season" TEXT, "genres" TEXT, "score" REAL, "popularity" INTEGER, "trending" INTEGER,
        "hidden" INTEGER, "archived_at" TEXT, "country_of_origin" TEXT, "duplicate_of_id" TEXT,
        "published_episode_count" INTEGER, "first_episode_published_at" TEXT, "latest_episode_published_at" TEXT, "updated_at" TEXT
      );
      CREATE TABLE "public_episode_projection" (
        "episode_id" TEXT PRIMARY KEY, "anime_id" TEXT, "season_number" INTEGER, "episode_number" INTEGER,
        "title" TEXT, "audio" TEXT, "published" INTEGER, "published_at" TEXT,
        "badge_lancamento" INTEGER, "badge_novo" INTEGER, "badge_final" INTEGER,
        "source_count" INTEGER, "has_playable_source" INTEGER, "updated_at" TEXT
      );
      CREATE TABLE "public_anime_alias_projection" (
        "old_id" TEXT PRIMARY KEY, "current_id" TEXT, "anilist_id" INTEGER, "mal_id" INTEGER,
        "kitsu_id" INTEGER, "title_norm" TEXT, "format" TEXT, "year" INTEGER, "is_dubbed" INTEGER
      );
    `);

    const catSpy = createWriteSpyClient(catRaw);
    const entSpy = createWriteSpyClient(entRaw);
    const epSpy = createWriteSpyClient(epRaw);
    const pubSpy = createWriteSpyClient(pubRaw);

    // Read-only checkpoint & lock inspection works
    const cp = await readCheckpointFromTursoSyncState(catSpy.spy, "kitsu", "anime");
    assert.deepEqual(cp, { updatedAt: "2026-12-27T08:00:00.000Z", id: "1" });
    const lockSnap = await inspectLockFromTursoSyncState(catSpy.spy, buildSyncLockEntityKey("kitsu", "anime"));
    assert.equal(lockSnap.locked, true);
    assert.equal(lockSnap.ownerToken, "proc-a");

    // Dry-run stores block writes
    const dryStores = createDryRunSyncStores({ client: catSpy.spy });
    await assert.rejects(
      dryStores.checkpoints.save("kitsu", "anime", { updatedAt: "2026-12-28T00:00:00.000Z", id: "2" }),
      DryRunMutationBlockedError,
    );
    await assert.rejects(
      dryStores.lock.acquire("sync-lock:kitsu:anime"),
      DryRunMutationBlockedError,
    );

    // Read-only proxy blocks ALL mutating operations
    const ro = createReadOnlyClientProxy(catSpy.spy);
    assert.throws(() => ro.execute(`INSERT INTO "catalog_anime" VALUES ('x','x',1)`), DryRunMutationBlockedError);
    assert.throws(() => ro.execute(`DELETE FROM "catalog_anime"`), DryRunMutationBlockedError);
    assert.throws(() => ro.batch([]), DryRunMutationBlockedError);
    assert.throws(() => ro.transaction("write"), DryRunMutationBlockedError);
    assert.throws(() => ro.migrate([]), DryRunMutationBlockedError);

    // Full Kitsu dry-run against real :memory: SQLite spies (with existing public read audit!)
    const show = makeKitsuAnimeResource({
      id: "2",
      title: "Bebop Movie",
      updatedAt: "2026-12-27T09:00:00.000Z",
    });
    const kitsuClient = new KitsuApiClient({
      minDelayMs: 0,
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes("filter%5Bsince%5D=")) {
          return jsonResponse({ data: [show.resource], links: { next: null } });
        }
        return jsonResponse({ data: [show.resource], included: show.included, links: { next: null } });
      },
    });

    const dryResult = await runKitsuIncrementalDryRun({
      kitsuClient,
      clients: {
        catalogPrincipal: catSpy.spy,
        entities: entSpy.spy,
        episodes: epSpy.spy,
        publicRead: pubSpy.spy,
      },
      includeExistingPublicReadAudit: false,
      pageSize: 5,
    });

    assert.equal(dryResult.mode, "DRY_RUN");
    assert.equal(dryResult.writesExecuted, 0);
    assert.equal(dryResult.plan.byDatabase["hikari-catalog-principal"].catalog_anime.inserts, 1);

    // Also test error path produces zero writes
    const failingKitsu = new KitsuApiClient({
      minDelayMs: 0,
      maxRetries: 0,
      fetchImpl: async () => jsonResponse({ errors: [{ status: "500" }] }, 500),
    });
    await assert.rejects(
      runKitsuIncrementalDryRun({
        kitsuClient: failingKitsu,
        clients: {
          catalogPrincipal: catSpy.spy,
          entities: entSpy.spy,
          episodes: epSpy.spy,
          publicRead: pubSpy.spy,
        },
      }),
      KitsuIncrementalPageError,
    );

    assert.equal(catSpy.writeAttempts.length, 0);
    assert.equal(entSpy.writeAttempts.length, 0);
    assert.equal(epSpy.writeAttempts.length, 0);
    assert.equal(pubSpy.writeAttempts.length, 0);
  } finally {
    catRaw.close();
    entRaw.close();
    epRaw.close();
    pubRaw.close();
  }
});

test("Lock contract enforces exclusivity, TTL expiration takeover, owner-token safety, and independent checkpoints", async () => {
  let fakeNowMs = Date.parse("2026-12-27T12:00:00.000Z");
  const lock = new InMemoryExclusiveSyncLock({
    leaseMs: 60_000,
    nowFn: () => fakeNowMs,
  });

  const key = buildSyncLockEntityKey("kitsu", "anime");
  const hA = await lock.tryAcquireHandle(key, "owner-A");
  assert.ok(hA);

  // Concurrent attempt by owner-B must fail while lease is active
  const hBWhileActive = await lock.tryAcquireHandle(key, "owner-B");
  assert.equal(hBWhileActive, null);

  // Owner-B cannot release or renew owner-A's lock
  assert.equal(await lock.releaseByOwner(key, "owner-B"), false);
  assert.equal(await lock.renewByOwner(key, "owner-B"), false);
  assert.equal(lock.inspect(key).ownerToken, "owner-A");

  // Advance clock past TTL expiry -> owner-B can safely take over
  fakeNowMs += 61_000;
  assert.equal(lock.inspect(key).expired, true);
  const hBAfterExpiry = await lock.tryAcquireHandle(key, "owner-B");
  assert.ok(hBAfterExpiry);
  assert.equal(lock.inspect(key).ownerToken, "owner-B");

  // Stale owner-A MUST NOT release owner-B's lock!
  assert.equal(await hA.release(), false);
  assert.equal(lock.inspect(key).ownerToken, "owner-B");

  // Owner-B cleanly releases
  assert.equal(await hBAfterExpiry.release(), true);
  assert.equal(lock.inspect(key).locked, false);

  // Independent checkpoints per source/entity
  const cpStore = new InMemoryCheckpointStore();
  await cpStore.save("kitsu", "anime", { updatedAt: "2026-12-27T10:00:00.000Z", id: "10" });
  await cpStore.save("taizen", "airing-schedule", {
    updatedAt: "2026-12-27T12:00:00.000Z",
    id: "taizen-window:1:2",
  });
  assert.deepEqual(cpStore.keys(), [
    buildSyncCheckpointEntityKey("kitsu", "anime"),
    buildSyncCheckpointEntityKey("taizen", "airing-schedule"),
  ]);
  assert.equal((await cpStore.load("kitsu", "anime"))?.id, "10");
  assert.equal((await cpStore.load("taizen", "airing-schedule"))?.id, "taizen-window:1:2");

  // Pure SQL contracts reuse turso_sync_state with owner-token predicate
  const sqlContract = buildFutureTursoLockSqlContract({
    lockKey: key,
    ownerToken: "owner-X",
    nowMs: fakeNowMs,
    leaseMs: 120_000,
  });
  const sqlOf = (stmt: string | { sql: string }) => (typeof stmt === "string" ? stmt : stmt.sql);
  assert.ok(sqlOf(sqlContract.acquire).includes(`"turso_sync_state"`));
  assert.ok(sqlOf(sqlContract.acquire).includes(`RETURNING "cursor_id"`));
  assert.ok(sqlOf(sqlContract.release).includes(`AND "cursor_id" = ?`));
  assert.ok(sqlOf(sqlContract.renew).includes(`AND "cursor_id" = ?`));

  const cpSql = buildFutureTursoCheckpointSqlContract({
    source: "kitsu",
    entity: "anime",
    cursor: { updatedAt: "2026-12-27T12:00:00.000Z", id: "42" },
    nowMs: fakeNowMs,
  });
  assert.ok(sqlOf(cpSql).includes(`INSERT INTO "turso_sync_state"`));
});

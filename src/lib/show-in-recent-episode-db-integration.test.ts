import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import type { Client } from "@libsql/client/web";
import type { Sql } from "@/lib/db";
import {
  buildAdminCatalogAnimeSavePayload,
  resolveAdminAnimeWithRemote,
} from "@/lib/overlay";
import { buildConsolidatedAnimePayload } from "@/lib/episode-writer";
import { handlePostCatalogAnime } from "@/routes/api/admin/catalog-anime";
import { fetchAdminCatalogSyncMetaFromDb } from "@/lib/admin-dashboard.functions";
import {
  applyDbCatalogOverlayToDetail,
  type CatalogIndex,
} from "@/lib/catalog-server-overlay.server";
import {
  executeGetHomeRecentlyAdded,
  invalidateHomeRecentlyAddedAllScopesAsync,
  resetHomeRecentlyAddedTestState,
} from "@/lib/home-recently-added.server";
import { getTursoHomeRecentlyAdded } from "@/lib/turso-catalog-read.server";
import {
  TURSO_CATALOG_MIGRATION_MANIFEST,
  TURSO_CATALOG_REQUIRED_TABLES,
  TURSO_EXPECTED_CATALOG_INDEXES,
} from "@/lib/turso-catalog-config";
import { applyAuthoritativeShowInRecentForTursoSync } from "@/lib/turso-sync.server";
import {
  HOME_RECENTLY_ADDED_GEN_KEY,
  HOME_RECENTLY_ADDED_REDIS_KEY,
  resolveCatalogScopedRedisKey,
  type RedisEvalClient,
} from "@/lib/redis";
import { EMPTY_PUBLIC_VISIBILITY_CONTEXT } from "@/lib/public-visibility";
import type { Anime, LocalAnime } from "@/lib/types";

function makeLocalAnime(overrides: Partial<LocalAnime> = {}): LocalAnime {
  return {
    id: "anilist-9001",
    anilistId: 9001,
    titles: {
      romaji: "Episode DB Anime",
      english: "Episode DB Anime EN",
      native: "エピソードDB",
    },
    titleRomaji: "Episode DB Anime",
    titleEnglish: "Episode DB Anime EN",
    titleNative: "エピソードDB",
    cover: "https://cdn.example.com/cover.jpg",
    banner: "https://cdn.example.com/banner.jpg",
    synopsis: "Sinopse teste",
    score: 85,
    genres: ["Action"],
    format: "TV",
    status: "RELEASING",
    episodesCount: 12,
    season: "SPRING",
    year: 2026,
    trailerId: null,
    hidden: false,
    source: "local",
    seasons: [{ id: "s-1", number: 1, title: "Temporada 1", episodes: [] }],
    updatedAt: 2000,
    createdAt: 1000,
    syncedAt: 2000,
    ...overrides,
  };
}

function makeRemoteAnime(overrides: Partial<Anime> = {}): Anime {
  return {
    id: "anilist-9001",
    serverCatalogId: "anilist-9001",
    anilistId: 9001,
    titles: {
      romaji: "Episode DB Anime",
      english: "Episode DB Anime EN",
      native: "エピソードDB",
    },
    cover: "https://cdn.example.com/cover.jpg",
    banner: "https://cdn.example.com/banner.jpg",
    synopsis: "Sinopse teste",
    score: 85,
    genres: ["Action"],
    format: "TV",
    status: "RELEASING",
    episodesCount: 12,
    season: "SPRING",
    year: 2026,
    trailerId: null,
    studios: [],
    streamingEpisodes: [],
    seasons: [{ id: "s-1", number: 1, title: "Temporada 1", episodes: [] }],
    recommendations: [],
    characters: [],
    staff: [],
    source: "local",
    catalogUpdatedAt: 2000,
    ...overrides,
  };
}

function createMockEpisodeSql(
  initialState: Record<string, boolean | null>,
  options?: { shouldThrow?: Error },
): {
  sql: Sql;
  state: Map<string, boolean | null>;
  queries: Array<{ text: string; params: unknown[] }>;
} {
  const state = new Map<string, boolean | null>(Object.entries(initialState));
  const queries: Array<{ text: string; params: unknown[] }> = [];

  const sql = (async <T = Record<string, unknown>>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<T[]> => {
    let text = strings[0] ?? "";
    for (let i = 0; i < values.length; i += 1) {
      text += `$${i + 1}${strings[i + 1] ?? ""}`;
    }
    return sql.query<T>(text, values);
  }) as unknown as Sql;

  sql.query = async <T = Record<string, unknown>>(
    text: string,
    params: unknown[] = [],
  ): Promise<T[]> => {
    queries.push({ text, params });
    if (options?.shouldThrow) {
      throw options.shouldThrow;
    }
    const normalized = text.replace(/\s+/g, " ").trim();

    if (normalized.startsWith('INSERT INTO "catalog_anime"')) {
      const id = String(params[0]);
      const showVal = params[2];
      if (typeof showVal === "boolean") {
        state.set(id, showVal);
      }
      return [{ id, showInRecent: state.get(id) ?? null }] as T[];
    }

    if (normalized.includes('FROM "catalog_anime"')) {
      if (normalized.includes("WHERE \"id\" = ANY(")) {
        const ids = Array.isArray(params[0]) ? params[0].map(String) : [];
        return ids
          .filter((id) => state.has(id) && state.get(id) !== null)
          .map((id) => ({ id, showInRecent: state.get(id) })) as T[];
      }
      if (normalized.includes('WHERE "id" = $1')) {
        const id = String(params[0]);
        if (!state.has(id)) return [] as T[];
        const val = state.get(id);
        return val === null ? ([] as T[]) : ([{ id, showInRecent: val }] as T[]);
      }
      if (normalized.includes('WHERE "show_in_recent" IS NOT NULL')) {
        return Array.from(state.entries())
          .filter(([, v]) => v !== null)
          .map(([id, showInRecent]) => ({ id, showInRecent })) as T[];
      }
      return Array.from(state.entries()).map(([id, showInRecent]) => ({
        id,
        showInRecent,
      })) as T[];
    }

    return [] as T[];
  };

  return { sql, state, queries };
}

function createMockCoreHomeSql(
  rows: Array<{
    id: string;
    title: string;
    coreShowInRecent: boolean;
    matchedEpisodeAnimeIds?: string[];
  }>,
): { sql: Sql; queryCount: () => number; lastSql: () => string } {
  let count = 0;
  let last = "";
  const sql = {
    query: async (text: string, params: unknown[] = []) => {
      if (!text.includes("resolved_episodes")) return [];
      count += 1;
      last = text;
      const allowedIds = Array.isArray(params[1])
        ? new Set(params[1].map(String))
        : null;
      return rows
        .filter((r) => {
          if (!allowedIds) return true;
          if (allowedIds.has(r.id)) return true;
          return (r.matchedEpisodeAnimeIds ?? []).some((id) => allowedIds.has(id));
        })
        .map((r, idx) => ({
          id: r.id,
          title: r.title,
          anilistId: 7000 + idx,
          malId: null,
          kitsuId: null,
          titleRomaji: r.title,
          titleEnglish: null,
          titleNative: null,
          cover: `https://cdn.example.com/${r.id}.jpg`,
          banner: null,
          synopsis: "Sinopse",
          format: "TV",
          status: "RELEASING",
          episodesCount: 12,
          year: 2026,
          season: "SPRING",
          genres: ["Action"],
          score: 82,
          trailerId: null,
          countryOfOrigin: "JP",
          duplicateOfId: null,
          show_in_recent: true,
          coreShowInRecent: r.coreShowInRecent,
          hasEpisode: true,
          hasDubbedEpisode: false,
          matchedEpisodeAnimeIds: r.matchedEpisodeAnimeIds ?? [r.id],
          lastPublishedAt: "2026-04-01T12:00:00.000Z",
          createdAt: "2026-04-01T00:00:00.000Z",
          updatedAt: "2026-04-01T12:00:00.000Z",
        }));
    },
  } as unknown as Sql;
  return { sql, queryCount: () => count, lastSql: () => last };
}

class ScopedMockRedis implements RedisEvalClient {
  store = new Map<string, string>();
  invalidatedKeys: string[] = [];

  async eval<TArgs extends unknown[] = unknown[], TData = unknown>(
    script: string,
    keys: string[],
    args: TArgs,
  ): Promise<TData> {
    if (script.includes("INCR")) {
      // INVALIDATE_PUBLIC_EPISODES_SCRIPT passa [genKey, valueKey]
      const [genKey, valKey] = keys;
      if (genKey) {
        const next = Number(this.store.get(genKey) ?? "0") + 1;
        this.store.set(genKey, String(next));
      }
      if (valKey) {
        this.store.delete(valKey);
        this.invalidatedKeys.push(valKey);
      }
      return "OK" as unknown as TData;
    }

    if (script.includes("GET_OR_FENCE") || (script.includes("redis.call('GET', KEYS[1])") && args.length === 0)) {
      const [valKey, genKey] = keys;
      if (valKey && this.store.has(valKey)) {
        return ["hit", `v1:${this.store.get(valKey)}`] as unknown as TData;
      }
      const gen = genKey ? (this.store.get(genKey) ?? "1") : "1";
      if (genKey && !this.store.has(genKey)) {
        this.store.set(genKey, gen);
      }
      return ["miss", `gen:${gen}`] as unknown as TData;
    }

    if (args.length >= 3 && keys.length >= 2) {
      // SET_PUBLIC_EPISODES_WITH_FENCE_SCRIPT passa [valueKey, genKey], [payload, fence, ts, ttl]
      const [valKey, genKey] = keys;
      const payload = String(args[0] ?? "");
      const fence = String(args[1] ?? "");
      const currentGen = `gen:${this.store.get(genKey) ?? "1"}`;
      if (fence && currentGen && fence !== currentGen) {
        return ["fenced", currentGen] as unknown as TData;
      }
      this.store.set(valKey, payload);
      return ["inserted", payload] as unknown as TData;
    }

    if (keys.length === 1 && args.length === 0) {
      const [genKey] = keys;
      const gen = this.store.get(genKey) ?? "1";
      if (!this.store.has(genKey)) this.store.set(genKey, gen);
      return [`gen:${gen}`] as unknown as TData;
    }

    return null as unknown as TData;
  }
}

function createMockTursoHomeClient(
  rows: Array<{ id: string; title: string; tursoShowInRecent: number }>,
  options?: { omitShowInRecentColumn?: boolean },
): {
  client: Client;
  capturedQueries: Array<{ sql: string; args: unknown[] }>;
} {
  const capturedQueries: Array<{ sql: string; args: unknown[] }> = [];
  const client = {
    execute: async (stmt: string | { sql: string; args?: unknown[] }) => {
      const sql = typeof stmt === "string" ? stmt : stmt.sql;
      const args = typeof stmt === "string" ? [] : (stmt.args ?? []);
      capturedQueries.push({ sql, args });

      if (sql.includes("sqlite_master")) {
        return {
          rows: [
            ...TURSO_CATALOG_REQUIRED_TABLES.map((name) => ({
              type: "table",
              name,
              sql: "",
            })),
            ...TURSO_EXPECTED_CATALOG_INDEXES.map((name) => ({
              type: "index",
              name,
              sql: "",
            })),
          ],
          columns: ["type", "name", "sql"],
        };
      }
      if (sql.includes("_turso_migrations")) {
        return {
          rows: TURSO_CATALOG_MIGRATION_MANIFEST.map((m) => ({
            version: m.version,
            name: m.name,
            applied_at: "2026-01-01T00:00:00.000Z",
          })),
          columns: ["version", "name", "applied_at"],
        };
      }
      if (sql.includes("PRAGMA table_info")) {
        return {
          rows: [
            ...(!options?.omitShowInRecentColumn
              ? [{ name: "show_in_recent" }]
              : []),
            { name: "country_of_origin" },
            { name: "duplicate_of_id" },
          ],
          columns: ["name"],
        };
      }
      if (sql.includes("resolved_episodes") || sql.includes("public_animes AS MATERIALIZED")) {
        const hasInClause = sql.includes('a."id" IN (');
        const allowed = hasInClause ? new Set(args.map(String)) : null;
        const matched = rows
          .filter((r) => (allowed ? allowed.has(r.id) : r.tursoShowInRecent === 1))
          .map((r, idx) => ({
            id: r.id,
            title: r.title,
            anilistId: 8000 + idx,
            malId: null,
            kitsuId: null,
            titleRomaji: r.title,
            titleEnglish: null,
            titleNative: null,
            cover: `https://cdn.example.com/${r.id}.jpg`,
            banner: null,
            synopsis: "Sinopse",
            format: "TV",
            status: "RELEASING",
            episodesCount: 12,
            year: 2026,
            season: "SPRING",
            genres: '["Action"]',
            score: 80,
            trailerId: null,
            countryOfOrigin: "JP",
            duplicateOfId: null,
            show_in_recent: r.tursoShowInRecent,
            hasEpisode: 1,
            hasDubbedEpisode: 0,
            lastPublishedAt: "2026-04-01T12:00:00.000Z",
            createdAt: "2026-04-01T00:00:00.000Z",
            updatedAt: "2026-04-01T12:00:00.000Z",
          }));
        return {
          rows: matched,
          columns: matched[0] ? Object.keys(matched[0]) : [],
        };
      }
      return { rows: [], columns: [] };
    },
    close: () => {},
  };
  return { client: client as unknown as Client, capturedQueries };
}

describe("Hikari Episode Storage (showInRecent) — integração isolada com mocks", () => {
  beforeEach(() => {
    resetHomeRecentlyAddedTestState();
  });

  it("1. Admin payload omite showInRecent ao editar capa/banner sem alteração explícita", () => {
    const payload = buildAdminCatalogAnimeSavePayload(
      makeLocalAnime({
        cover: "https://cdn.example.com/nova-capa.jpg",
        banner: "https://cdn.example.com/novo-banner.jpg",
        showInRecent: true,
      }),
      { cover: true, banner: true },
      false,
      false,
    );
    assert.equal(payload.showInRecentExplicitlyEdited, false);
    assert.equal("showInRecent" in payload, false);
  });

  it("2. Admin payload envia showInRecent e flag explícita ao alternar checkbox (true e false)", () => {
    const enablePayload = buildAdminCatalogAnimeSavePayload(
      makeLocalAnime({ showInRecent: true }),
      { cover: false, banner: false },
      false,
      true,
    );
    assert.equal(enablePayload.showInRecentExplicitlyEdited, true);
    assert.equal(enablePayload.showInRecent, true);

    const disablePayload = buildAdminCatalogAnimeSavePayload(
      makeLocalAnime({ showInRecent: false }),
      { cover: false, banner: false },
      false,
      true,
    );
    assert.equal(disablePayload.showInRecentExplicitlyEdited, true);
    assert.equal(disablePayload.showInRecent, false);
  });

  it("3. Consolidação de episódios nunca envia showInRecent", () => {
    const payload = buildConsolidatedAnimePayload(
      makeLocalAnime({
        showInRecent: true,
        seasons: [
          {
            id: "s-1",
            number: 1,
            title: "Temporada 1",
            episodes: [{ id: "ep-1", number: 1, title: "Episódio 1", published: true }],
          },
        ],
      }),
    );
    assert.equal(payload.showInRecentExplicitlyEdited, false);
    assert.equal("showInRecent" in payload, false);
  });

  it("4. API Admin não grava no Episode DB e remove showInRecent do payload CORE quando não há flag explícita", async () => {
    const epMock = createMockEpisodeSql({ "anilist-9001": false });
    const redis = new ScopedMockRedis();
    let capturedCorePayload: Record<string, unknown> | null = null;

    const req = new Request("http://localhost/api/admin/catalog-anime", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "anilist-9001",
        title: "Episode DB Anime",
        showInRecent: true,
        showInRecentExplicitlyEdited: false,
      }),
    });

    const res = await handlePostCatalogAnime(
      { request: req },
      {
        assertSameSite: () => {},
        requireAdmin: async () => "admin-1",
        redisOverride: redis,
        withEpisodeTransactionOverride: async (fn) => fn(epMock.sql),
        executeUpsert: async (payload) => {
          capturedCorePayload = payload as unknown as Record<string, unknown>;
          return {
            ok: true,
            animeId: payload.id,
            canonicalId: payload.id,
            created: false,
            updated: true,
            seasonsUpserted: 0,
            episodesUpserted: 0,
            episodesPruned: 0,
            aliasesMerged: 0,
            changedAnimeIds: [payload.id],
          } as Awaited<ReturnType<typeof import("@/lib/catalog-admin-ops.server").executeAdminUpsertCatalogAnime>>;
        },
      },
    );

    assert.equal(res.status, 200);
    assert.equal(epMock.state.get("anilist-9001"), false);
    assert.equal(epMock.queries.length, 0);
    assert.equal(capturedCorePayload?.showInRecent, undefined);
    assert.equal(capturedCorePayload?.showInRecentExplicitlyEdited, false);
  });

  it("5. API Admin retorna 400 se showInRecentExplicitlyEdited=true sem boolean", async () => {
    const epMock = createMockEpisodeSql({ "anilist-9001": false });
    const req = new Request("http://localhost/api/admin/catalog-anime", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "anilist-9001",
        title: "Episode DB Anime",
        showInRecent: null,
        showInRecentExplicitlyEdited: true,
      }),
    });

    const res = await handlePostCatalogAnime(
      { request: req },
      {
        assertSameSite: () => {},
        requireAdmin: async () => "admin-1",
        withEpisodeTransactionOverride: async (fn) => fn(epMock.sql),
      },
    );

    assert.equal(res.status, 400);
    const json = (await res.json()) as { code?: string };
    assert.equal(json.code, "INVALID_SHOW_IN_RECENT");
    assert.equal(epMock.queries.length, 0);
  });

  it("6. API Admin grava false/true explícito no Episode DB e invalida neon+turso mesmo se CORE falhar", async () => {
    const epMock = createMockEpisodeSql({ "anilist-9001": true });
    const redis = new ScopedMockRedis();

    const req = new Request("http://localhost/api/admin/catalog-anime", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "anilist-9001",
        title: "Episode DB Anime",
        showInRecent: false,
        showInRecentExplicitlyEdited: true,
      }),
    });

    const res = await handlePostCatalogAnime(
      { request: req },
      {
        assertSameSite: () => {},
        requireAdmin: async () => "admin-1",
        redisOverride: redis,
        withEpisodeTransactionOverride: async (fn) => fn(epMock.sql),
        executeUpsert: async () => {
          throw new Error("CORE temporarily down");
        },
      },
    );

    assert.equal(res.status, 200);
    assert.equal(epMock.state.get("anilist-9001"), false);
    const json = (await res.json()) as {
      ok: boolean;
      episodeDbConfirmed: boolean;
      coreUnavailable: boolean;
      showInRecent: boolean;
    };
    assert.equal(json.ok, true);
    assert.equal(json.episodeDbConfirmed, true);
    assert.equal(json.coreUnavailable, true);
    assert.equal(json.showInRecent, false);

    const neonKey = resolveCatalogScopedRedisKey(HOME_RECENTLY_ADDED_REDIS_KEY, "neon");
    const tursoKey = resolveCatalogScopedRedisKey(HOME_RECENTLY_ADDED_REDIS_KEY, "turso");
    assert.ok(redis.invalidatedKeys.includes(neonKey));
    assert.ok(redis.invalidatedKeys.includes(tursoKey));
  });

  it("7. fetchAdminCatalogSyncMetaFromDb lê showInRecent do Episode DB, omite ausente e propaga erro", async () => {
    const coreSql = {
      query: async () => [
        {
          id: "anime-a",
          anilistId: 1,
          malId: null,
          kitsuId: null,
          cover: null,
          banner: null,
          title: "Anime A",
          titleRomaji: "Anime A",
          titleEnglish: null,
          titleNative: null,
          hidden: false,
          show_in_recent: true, // stale CORE value
          updatedAt: "2026-04-01T00:00:00.000Z",
        },
        {
          id: "anime-b",
          anilistId: 2,
          malId: null,
          kitsuId: null,
          cover: null,
          banner: null,
          title: "Anime B",
          titleRomaji: "Anime B",
          titleEnglish: null,
          titleNative: null,
          hidden: false,
          show_in_recent: true, // stale CORE value, absent in Episode DB
          updatedAt: "2026-04-01T00:00:00.000Z",
        },
      ],
    } as unknown as Sql;

    const epMock = createMockEpisodeSql({ "anime-a": false });
    const meta = await fetchAdminCatalogSyncMetaFromDb(coreSql, undefined, {
      episodeSqlOverride: epMock.sql,
    });
    assert.equal(meta[0]?.showInRecent, false);
    assert.equal("showInRecent" in (meta[1] ?? {}), false);

    const failingEp = createMockEpisodeSql({}, { shouldThrow: new Error("Episode DB down") });
    await assert.rejects(
      () =>
        fetchAdminCatalogSyncMetaFromDb(coreSql, undefined, {
          episodeSqlOverride: failingEp.sql,
        }),
      /Episode DB down/,
    );
  });

  it("8. applyDbCatalogOverlayToDetail usa Episode DB sobre índice antigo e remove campo quando ausente", async () => {
    const baseRow = {
      id: "anilist-9001",
      title: "Episode DB Anime",
      anilistId: 9001,
      malId: null,
      kitsuId: null,
      titleRomaji: "Episode DB Anime",
      titleEnglish: null,
      titleNative: null,
      cover: null,
      banner: null,
      synopsis: null,
      format: "TV",
      status: "RELEASING",
      episodesCount: 12,
      year: 2026,
      season: "SPRING",
      genres: [],
      trailerId: null,
      hidden: false,
      showInRecent: true, // stale index value
      score: 85,
      updatedAt: "2026-04-01T00:00:00.000Z",
    };

    const index: CatalogIndex = {
      byId: new Map([[baseRow.id, baseRow]]),
      byAnilistId: new Map([[9001, baseRow]]),
      byMalId: new Map(),
      byKitsuId: new Map(),
      byTitleNorm: new Map(),
      byAliasNorm: new Map(),
      updatedAt: Date.now(),
    };

    const epFalse = createMockEpisodeSql({ "anilist-9001": false });
    const resFalse = await applyDbCatalogOverlayToDetail(
      makeRemoteAnime({ showInRecent: true }),
      "anilist-9001",
      {
        includeBlocked: true,
        visCtx: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
        catalogIndex: index,
        episodeSqlOverride: epFalse.sql,
      },
    );
    assert.equal(resFalse?.showInRecent, false);

    const epAbsent = createMockEpisodeSql({});
    const resAbsent = await applyDbCatalogOverlayToDetail(
      makeRemoteAnime({ showInRecent: true }),
      "anilist-9001",
      {
        includeBlocked: true,
        visCtx: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
        catalogIndex: index,
        episodeSqlOverride: epAbsent.sql,
      },
    );
    assert.equal(resAbsent?.showInRecent, undefined);
  });

  it("9. resolveAdminAnimeWithRemote não mantém true local obsoleto quando remoto é undefined sem edição pendente", () => {
    const staleLocal = makeLocalAnime({
      showInRecent: true,
      showInRecentExplicitlyEdited: false,
      updatedAt: 2000,
      syncedAt: 2000,
    });
    const remoteUndefined = makeRemoteAnime({
      showInRecent: undefined,
      catalogUpdatedAt: 2000,
    });
    const reconciled = resolveAdminAnimeWithRemote(staleLocal, remoteUndefined);
    assert.equal(reconciled?.showInRecent, undefined);

    const explicitPending = makeLocalAnime({
      showInRecent: true,
      showInRecentExplicitlyEdited: true,
      updatedAt: 3000,
      syncedAt: 1000,
    });
    const preserved = resolveAdminAnimeWithRemote(explicitPending, remoteUndefined);
    assert.equal(preserved?.showInRecent, true);
  });

  it("10. Home exibe anime com Episode DB true (mesmo CORE false) e oculta Episode DB false (mesmo CORE true)", async () => {
    const epMock = createMockEpisodeSql({
      "anime-on": true,
      "anime-off": false,
    });
    const core = createMockCoreHomeSql([
      { id: "anime-on", title: "Enabled In EpDb", coreShowInRecent: false },
      { id: "anime-off", title: "Disabled In EpDb", coreShowInRecent: true },
    ]);

    const res = await executeGetHomeRecentlyAdded({
      sqlOverride: core.sql,
      episodeSqlOverride: epMock.sql,
      bypassCache: true,
      sourceScopeOverride: "neon",
    });

    assert.equal(res.status, "success");
    assert.deepEqual(
      res.items.map((a) => a.id),
      ["anime-on"],
    );
    assert.equal(res.items[0]?.showInRecent, true);
    assert.equal(core.lastSql().includes('COALESCE(a."show_in_recent", true)'), false);
  });

  it("11. Home detecta L1/L2 obsoletos via enabledIdsKey e reconstrói em true->false e false->true", async () => {
    const epMock = createMockEpisodeSql({
      "anime-1": true,
      "anime-2": false,
    });
    const core = createMockCoreHomeSql([
      { id: "anime-1", title: "Anime 1", coreShowInRecent: true },
      { id: "anime-2", title: "Anime 2", coreShowInRecent: true },
    ]);
    const redis = new ScopedMockRedis();

    const first = await executeGetHomeRecentlyAdded({
      sqlOverride: core.sql,
      episodeSqlOverride: epMock.sql,
      redisOverride: redis,
      sourceScopeOverride: "neon",
      scheduleWrite: (p) => {
        void p;
      },
    });
    assert.deepEqual(first.items.map((a) => a.id), ["anime-1"]);

    // Alterna true -> false e false -> true no novo Neon sem limpar Redis manualmente
    epMock.state.set("anime-1", false);
    epMock.state.set("anime-2", true);

    const second = await executeGetHomeRecentlyAdded({
      sqlOverride: core.sql,
      episodeSqlOverride: epMock.sql,
      redisOverride: redis,
      sourceScopeOverride: "neon",
    });
    assert.deepEqual(second.items.map((a) => a.id), ["anime-2"]);
    assert.equal(core.queryCount(), 2);
  });

  it("12. Home trata payload legado no Redis sem enabledIdsKey como obsoleto e reconstrói", async () => {
    const epMock = createMockEpisodeSql({ "anime-fresh": true });
    const core = createMockCoreHomeSql([
      { id: "anime-fresh", title: "Fresh Anime", coreShowInRecent: true },
    ]);
    const redis = new ScopedMockRedis();
    const neonKey = resolveCatalogScopedRedisKey(HOME_RECENTLY_ADDED_REDIS_KEY, "neon");
    const genKey = resolveCatalogScopedRedisKey(HOME_RECENTLY_ADDED_GEN_KEY, "neon");

    redis.store.set(genKey, "1");
    redis.store.set(
      neonKey,
      JSON.stringify({
        fence: "gen:1",
        fetchedAt: Date.now(),
        data: {
          status: "success",
          total: 1,
          items: [
            {
              id: "anime-legacy-stale",
              titles: { romaji: "Stale Legacy", english: "", native: "" },
              cover: null,
              banner: null,
              synopsis: "",
              format: "TV",
              status: "RELEASING",
              episodesCount: 12,
              season: "SPRING",
              year: 2026,
              genres: [],
              score: 80,
              trailerId: null,
              showInRecent: true,
              hasEpisode: true,
            },
          ],
        },
      }),
    );

    const res = await executeGetHomeRecentlyAdded({
      sqlOverride: core.sql,
      episodeSqlOverride: epMock.sql,
      redisOverride: redis,
      sourceScopeOverride: "neon",
    });
    assert.equal(res.status, "success");
    assert.deepEqual(res.items.map((a) => a.id), ["anime-fresh"]);
    assert.equal(core.queryCount(), 1);
  });

  it("13. Home retorna erro explícito quando Episode DB falha e empty quando nenhum habilitado", async () => {
    const failingEp = createMockEpisodeSql({}, { shouldThrow: new Error("conn refused") });
    const core = createMockCoreHomeSql([
      { id: "anime-1", title: "Anime 1", coreShowInRecent: true },
    ]);

    const errRes = await executeGetHomeRecentlyAdded({
      sqlOverride: core.sql,
      episodeSqlOverride: failingEp.sql,
      bypassCache: true,
      sourceScopeOverride: "neon",
    });
    assert.equal(errRes.status, "error");
    assert.equal(errRes.errorCode, "EPISODE_DB_RECENT_ERROR");
    assert.equal(errRes.items.length, 0);

    const emptyEp = createMockEpisodeSql({ "anime-1": false });
    const emptyRes = await executeGetHomeRecentlyAdded({
      sqlOverride: core.sql,
      episodeSqlOverride: emptyEp.sql,
      bypassCache: true,
      sourceScopeOverride: "neon",
    });
    assert.equal(emptyRes.status, "empty");
    assert.equal(emptyRes.items.length, 0);
  });

  it("14. Turso Home usa allowedAnimeIds e ignora show_in_recent=0 obsoleto no Turso", async () => {
    const tursoMock = createMockTursoHomeClient([
      { id: "anime-turso-stale-zero", title: "Turso Stale Zero", tursoShowInRecent: 0 },
      { id: "anime-turso-stale-one", title: "Turso Stale One", tursoShowInRecent: 1 },
    ]);

    const res = await getTursoHomeRecentlyAdded({
      clientOverride: tursoMock.client,
      visCtx: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
      allowedAnimeIds: ["anime-turso-stale-zero"],
    });

    assert.equal(res.status, "success");
    assert.deepEqual(res.items.map((a) => a.id), ["anime-turso-stale-zero"]);
    assert.equal(res.items[0]?.showInRecent, true);
    const mainQuery = tursoMock.capturedQueries.find((q) =>
      q.sql.includes("public_animes AS MATERIALIZED"),
    );
    assert.ok(mainQuery?.sql.includes('a."id" IN (?)'));
    assert.equal(mainQuery?.sql.includes("COALESCE(a.\"show_in_recent\""), false);
  });

  it("15. Recém-adicionados não consulta show_in_recent quando o ID vem do banco autoritativo", async () => {
    const tursoMock = createMockTursoHomeClient(
      [{ id: "anime-without-column", title: "Anime sem coluna", tursoShowInRecent: 0 }],
      { omitShowInRecentColumn: true },
    );

    const res = await getTursoHomeRecentlyAdded({
      clientOverride: tursoMock.client,
      visCtx: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
      allowedAnimeIds: ["anime-without-column"],
    });

    assert.equal(res.status, "success");
    assert.deepEqual(res.items.map((a) => a.id), ["anime-without-column"]);
    assert.equal(res.items[0]?.showInRecent, true);
    const mainQuery = tursoMock.capturedQueries.find((q) =>
      q.sql.includes("public_animes AS MATERIALIZED"),
    );
    assert.ok(mainQuery);
    assert.ok(mainQuery.sql.includes('NULL AS "show_in_recent"'));
    assert.equal(mainQuery.sql.includes('a."show_in_recent"'), false);
  });

  it("16. Sync Turso mapeia true->1, false->0 e ausente->0 (nunca 1) e invalidação cobre neon+turso", async () => {
    const epMock = createMockEpisodeSql({
      "anime-true": true,
      "anime-false": false,
    });
    const synced = await applyAuthoritativeShowInRecentForTursoSync(
      [
        { id: "anime-true", show_in_recent: 0 },
        { id: "anime-false", show_in_recent: 1 },
        { id: "anime-absent", show_in_recent: 1 },
      ],
      { episodeSqlOverride: epMock.sql },
    );
    assert.equal(synced[0]?.show_in_recent, 1);
    assert.equal(synced[1]?.show_in_recent, 0);
    assert.equal(synced[2]?.show_in_recent, 0);

    const redis = new ScopedMockRedis();
    const inv = await invalidateHomeRecentlyAddedAllScopesAsync(redis);
    assert.equal(inv.ok, true);
    assert.ok(
      redis.invalidatedKeys.includes(
        resolveCatalogScopedRedisKey(HOME_RECENTLY_ADDED_REDIS_KEY, "neon"),
      ),
    );
    assert.ok(
      redis.invalidatedKeys.includes(
        resolveCatalogScopedRedisKey(HOME_RECENTLY_ADDED_REDIS_KEY, "turso"),
      ),
    );
  });

  it("18. Importação Kitsu gera UUID Hikari no PostgreSQL Admin e preserva Recém-Adicionados", async () => {
    const epMock = createMockEpisodeSql({});
    const redis = new ScopedMockRedis();
    let savedAnimeId = "";
    const req = new Request("http://localhost/api/admin/catalog-anime", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "kitsu-123",
        kitsuId: 123,
        kitsuCatalogImport: true,
        title: "Kitsu Recent Anime",
        showInRecent: true,
        showInRecentExplicitlyEdited: true,
      }),
    });

    const res = await handlePostCatalogAnime(
      { request: req },
      {
        assertSameSite: () => {},
        requireAdmin: async () => "admin-1",
        redisOverride: redis,
        executeUpsert: async (payload) => {
          savedAnimeId = payload.id;
          epMock.state.set(payload.id, true);
          return {
            animeId: payload.id,
            reusedOriginalId: false,
            matchedBy: "kitsu_id",
            aliases: [payload.id],
            cover: null,
            banner: null,
            updatedAt: Date.now(),
          };
        },
      },
    );

    assert.equal(res.status, 200);
    assert.match(savedAnimeId, /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    assert.equal(epMock.state.get(savedAnimeId), true);
    const json = (await res.json()) as {
      ok: boolean;
      neonCommitted?: boolean;
      animeId?: string;
      showInRecent?: boolean;
    };
    assert.equal(json.ok, true);
    assert.equal(json.neonCommitted, true);
    assert.equal(json.animeId, savedAnimeId);
    assert.equal(json.showInRecent, true);
    assert.ok(
      redis.invalidatedKeys.includes(
        resolveCatalogScopedRedisKey(HOME_RECENTLY_ADDED_REDIS_KEY, "neon"),
      ),
    );
    assert.ok(
      redis.invalidatedKeys.includes(
        resolveCatalogScopedRedisKey(HOME_RECENTLY_ADDED_REDIS_KEY, "turso"),
      ),
    );
  });

  it("17. Home usa snapshot já validado em L1/L2 quando Episode DB falha transitoriamente (sem bypassCache) e mantém fail-closed em cache frio", async () => {
    resetHomeRecentlyAddedTestState();
    const core = createMockCoreHomeSql([
      { id: "anime-warm", title: "Anime Warm", coreShowInRecent: true },
    ]);
    const okEp = createMockEpisodeSql({ "anime-warm": true });
    const failingEp = createMockEpisodeSql({}, { shouldThrow: new Error("quota exceeded") });
    const redis = new ScopedMockRedis();

    // 1) Cache frio + falha no Episode DB -> fail-closed
    const coldRes = await executeGetHomeRecentlyAdded({
      sqlOverride: core.sql,
      episodeSqlOverride: failingEp.sql,
      redisOverride: redis,
    });
    assert.equal(coldRes.status, "error");
    assert.equal(coldRes.errorCode, "EPISODE_DB_RECENT_ERROR");
    assert.equal(coldRes.items.length, 0);

    // 2) Popula L1 + L2 com snapshot validado pelo Episode DB
    const warmRes = await executeGetHomeRecentlyAdded({
      sqlOverride: core.sql,
      episodeSqlOverride: okEp.sql,
      redisOverride: redis,
    });
    assert.equal(warmRes.status, "success");
    assert.deepEqual(warmRes.items.map((a) => a.id), ["anime-warm"]);

    // 3) Falha transitória com L1 quente -> retorna snapshot validado em vez de bloquear Home
    const l1Fallback = await executeGetHomeRecentlyAdded({
      sqlOverride: core.sql,
      episodeSqlOverride: failingEp.sql,
      redisOverride: redis,
    });
    assert.equal(l1Fallback.status, "success");
    assert.deepEqual(l1Fallback.items.map((a) => a.id), ["anime-warm"]);

    // 4) Falha transitória com bypassCache: true -> mantém fail-closed
    const bypassRes = await executeGetHomeRecentlyAdded({
      sqlOverride: core.sql,
      episodeSqlOverride: failingEp.sql,
      redisOverride: redis,
      bypassCache: true,
    });
    assert.equal(bypassRes.status, "error");
    assert.equal(bypassRes.errorCode, "EPISODE_DB_RECENT_ERROR");
  });
});

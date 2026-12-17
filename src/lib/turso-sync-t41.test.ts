import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { createClient } from "@libsql/client/node";
import type { Client } from "@libsql/client/web";
import type { Sql } from "@/lib/db";
import { BLOCKED_ANILIST_IDS } from "@/lib/public-visibility";
import { resetTursoCatalogClientForTests } from "@/lib/turso-catalog";
import {
  getConfiguredCatalogReadSource,
  isTursoCatalogReadEnabled,
  isTursoCatalogSyncEnabled,
  resetTursoCatalogReadinessCacheForTests,
} from "@/lib/turso-catalog-config";
import {
  listTursoEpisodeSources,
  resolveTursoEpisodeSource,
} from "@/lib/turso-catalog-read.server";
import { compareNeonAndTursoCatalogIntegrity } from "@/lib/turso-integrity.server";
import {
  LATEST_TURSO_CATALOG_SCHEMA_VERSION,
  ensureTursoCatalogSchema,
  inspectTursoCatalogSchema,
} from "@/lib/turso-schema.server";
import {
  TURSO_SYNC_LOCK_KEY,
  syncCatalogNeonToTurso,
  type TursoSyncRedisLike,
} from "@/lib/turso-sync.server";

const openClients: Client[] = [];

function createMemoryClient(): Client {
  const client = createClient({ url: ":memory:" }) as unknown as Client;
  openClients.push(client);
  return client;
}

afterEach(() => {
  resetTursoCatalogClientForTests();
  resetTursoCatalogReadinessCacheForTests();
  while (openClients.length > 0) {
    const c = openClients.pop();
    try {
      c?.close();
    } catch {
      // ignore close cleanup
    }
  }
});

interface MockRedisOptions {
  failSet?: boolean;
  failGet?: boolean;
  loseLockOnGetCall?: number;
  loseLockOnRenewCall?: number;
}

function createMockRedis(options?: MockRedisOptions): {
  redis: TursoSyncRedisLike;
  store: Map<string, string>;
  calls: string[];
} {
  const store = new Map<string, string>();
  const calls: string[] = [];
  let getCount = 0;
  let renewCount = 0;

  const redis: TursoSyncRedisLike = {
    async set(key, value, opts) {
      calls.push(`SET:${key}`);
      if (options?.failSet) {
        throw new Error("Upstash Redis SET connection refused");
      }
      if (opts?.nx && store.has(key)) {
        return null;
      }
      store.set(key, value);
      return "OK";
    },
    async get(key) {
      calls.push(`GET:${key}`);
      getCount += 1;
      if (options?.failGet) {
        throw new Error("Upstash Redis GET connection timeout");
      }
      if (
        typeof options?.loseLockOnGetCall === "number" &&
        getCount >= options.loseLockOnGetCall &&
        key === TURSO_SYNC_LOCK_KEY
      ) {
        store.delete(key);
        return null;
      }
      return store.get(key) ?? null;
    },
    async del(key) {
      calls.push(`DEL:${key}`);
      return store.delete(key) ? 1 : 0;
    },
    async eval(script, keys, args) {
      const key = keys[0] ?? "";
      const token = String(args[0] ?? "");
      if (script.includes("EXPIRE")) {
        calls.push(`EVAL_RENEW:${key}`);
        renewCount += 1;
        if (
          typeof options?.loseLockOnRenewCall === "number" &&
          renewCount >= options.loseLockOnRenewCall
        ) {
          store.delete(key);
          return 0 as never;
        }
        if (store.get(key) === token) {
          return 1 as never;
        }
        return 0 as never;
      }
      if (script.includes("DEL")) {
        calls.push(`EVAL_RELEASE:${key}`);
        if (store.get(key) === token) {
          store.delete(key);
          return 1 as never;
        }
        return 0 as never;
      }
      return 0 as never;
    },
  };

  return { redis, store, calls };
}

interface CatalogDataset {
  catalog_anime: Array<Record<string, unknown>>;
  catalog_season: Array<Record<string, unknown>>;
  catalog_episode: Array<Record<string, unknown>>;
  episode_sources: Array<Record<string, unknown>>;
  catalog_anime_id_alias: Array<Record<string, unknown>>;
  anime_alias: Array<Record<string, unknown>>;
}

function makeAnime(id: string, overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    id,
    title: `Anime ${id}`,
    anilistId: null,
    malId: null,
    kitsuId: null,
    titleRomaji: `Romaji ${id}`,
    titleEnglish: `English ${id}`,
    titleNative: `Native ${id}`,
    cover: `https://cdn.example/${id}-cover.jpg`,
    banner: `https://cdn.example/${id}-banner.jpg`,
    synopsis: `Synopsis ${id}`,
    format: "TV",
    status: "FINISHED",
    episodesCount: 12,
    year: 2024,
    season: "WINTER",
    genres: ["Action", "Fantasy"],
    trailerId: null,
    title_norm: `anime ${id}`,
    search_blob: `anime ${id}`,
    hidden: false,
    score: 82,
    popularity: 10000,
    trending: 500,
    archived_at: null,
    episode_history: [],
    country_of_origin: "JP",
    duplicate_of_id: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
    ...overrides,
  };
}

function makeEpisode(
  id: string,
  animeId: string,
  number: number,
  overrides?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    id,
    animeId,
    seasonNumber: 1,
    number,
    title: `Episode ${number}`,
    thumbnail: `https://cdn.example/${id}.jpg`,
    duration: "24:00",
    synopsis: `Ep ${number}`,
    videoUrl: `https://cdn.example/${id}.m3u8`,
    videoUrl2: null,
    videoUrl3: null,
    videoUrl4: null,
    videoUrl5: null,
    hikari_player_episode_id: `hp-${id}`,
    audio: "sub",
    opening_start_seconds: 90,
    opening_end_seconds: 180,
    badge_lancamento: false,
    badge_novo: false,
    badge_final: false,
    published: true,
    publishedAt: "2026-01-02T00:00:00.000Z",
    createdAt: "2026-01-02T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
    ...overrides,
  };
}

function makeSource(
  id: string,
  episodeId: string,
  overrides?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    id,
    episode_id: episodeId,
    provider: "anitube22",
    external_id: `ext-${id}`,
    lang: "sub",
    quality: "1080p",
    priority: 1,
    status: "active",
    fail_count: 0,
    last_checked_at: "2026-01-02T00:05:00.000Z",
    name_path: `path-${id}`,
    url_path: `/watch/${id}`,
    img_url: null,
    page_url: `https://player.example/${id}`,
    direct_url: `https://cdn.example/${id}.m3u8`,
    resolved_at: "2026-01-02T00:05:00.000Z",
    created_at: "2026-01-02T00:01:00.000Z",
    ...overrides,
  };
}

function createRealisticDataset(): CatalogDataset {
  const blockedId = Array.from(BLOCKED_ANILIST_IDS)[0] ?? 999999;
  return {
    catalog_anime: [
      makeAnime("anime-b", {
        anilistId: 1001,
        malId: 2001,
        kitsuId: 3001,
        updatedAt: "2026-01-02T00:00:00.000Z",
      }),
      makeAnime("anime-c", {
        anilistId: 1002,
        malId: 2002,
        kitsuId: 3002,
        updatedAt: "2026-01-02T00:01:00.000Z",
      }),
      makeAnime("anime-hidden", {
        anilistId: 1003,
        hidden: true,
        updatedAt: "2026-01-02T00:02:00.000Z",
      }),
      makeAnime("anime-archived", {
        anilistId: 1004,
        archived_at: "2026-01-05T00:00:00.000Z",
        updatedAt: "2026-01-02T00:03:00.000Z",
      }),
      makeAnime("anime-cn", {
        anilistId: 1005,
        country_of_origin: "CN",
        updatedAt: "2026-01-02T00:04:00.000Z",
      }),
      makeAnime("anime-blocked", {
        anilistId: blockedId,
        updatedAt: "2026-01-02T00:05:00.000Z",
      }),
    ],
    catalog_season: [
      {
        animeId: "anime-b",
        number: 1,
        title: "Temporada 1",
        position: 0,
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      {
        animeId: "anime-c",
        number: 1,
        title: "Temporada 1 Original",
        position: 1,
        createdAt: "2026-01-01T00:01:00.000Z",
      },
    ],
    catalog_episode: [
      makeEpisode("ep-b-1", "anime-b", 1),
      makeEpisode("ep-b-draft", "anime-b", 2, {
        published: false,
        publishedAt: null,
        createdAt: "2026-01-01T10:00:00.000Z",
        updatedAt: "2026-01-01T10:00:00.000Z",
      }),
      makeEpisode("ep-c-1", "anime-c", 1),
      makeEpisode("ep-hidden-1", "anime-hidden", 1),
      makeEpisode("ep-archived-1", "anime-archived", 1),
      makeEpisode("ep-cn-1", "anime-cn", 1),
      makeEpisode("ep-blocked-1", "anime-blocked", 1),
    ],
    episode_sources: [
      makeSource("src-b-1", "ep-b-1", { priority: 2 }),
      makeSource("src-b-2", "ep-b-1", {
        provider: "goyabu",
        priority: 1,
        direct_url: "https://cdn.example/src-b-2-v1.m3u8",
      }),
      makeSource("src-b-draft", "ep-b-draft", {
        created_at: "2026-01-01T10:01:00.000Z",
        last_checked_at: null,
        resolved_at: null,
      }),
      makeSource("src-c-1", "ep-c-1", { provider: "goyabu" }),
      makeSource("src-hidden-1", "ep-hidden-1"),
      makeSource("src-archived-1", "ep-archived-1"),
      makeSource("src-cn-1", "ep-cn-1"),
      makeSource("src-blocked-1", "ep-blocked-1"),
    ],
    catalog_anime_id_alias: [
      {
        old_id: "legacy-b",
        current_id: "anime-b",
        anilist_id: 1001,
        mal_id: 2001,
        kitsu_id: 3001,
        title_norm: "anime b",
        format: "TV",
        year: 2024,
        is_dubbed: false,
        episode_history: [],
        archived_at: null,
        created_at: "2026-01-01T00:00:00.000Z",
        updated_at: "2026-01-01T00:00:00.000Z",
      },
    ],
    anime_alias: [
      {
        anime_id: "anime-b",
        alias: "Alias Inicial B",
        alias_norm: "alias inicial b",
      },
      {
        anime_id: "anime-c",
        alias: "Alias Inicial C",
        alias_norm: "alias inicial c",
      },
    ],
  };
}

interface MockNeonOptions {
  onQuery?: (sqlText: string, params: unknown[], count: number) => Promise<void> | void;
  interceptResult?: (
    sqlText: string,
    params: unknown[],
    count: number,
  ) => unknown;
}

function createT41MockNeonSql(
  dataset: CatalogDataset,
  options?: MockNeonOptions,
): { sql: Sql; getQueryCount: () => number; queries: string[] } {
  let count = 0;
  const queries: string[] = [];

  const run = async <T>(text: string, params: unknown[] = []): Promise<T[]> => {
    count += 1;
    const normalized = text.replace(/\s+/g, " ").trim();
    queries.push(normalized);
    if (options?.onQuery) {
      await options.onQuery(normalized, params, count);
    }
    if (options?.interceptResult) {
      const intercepted = options.interceptResult(normalized, params, count);
      if (intercepted !== undefined) {
        return intercepted as T[];
      }
    }

    if (normalized.includes('FROM "catalog_anime_id_alias"')) {
      if (normalized.includes("ANY($1") && Array.isArray(params[0])) {
        const idSet = new Set((params[0] as unknown[]).map(String));
        return dataset.catalog_anime_id_alias.filter((r) =>
          idSet.has(String(r.old_id)),
        ) as T[];
      }
      if (normalized.includes('ORDER BY "old_id" ASC')) {
        const sorted = [...dataset.catalog_anime_id_alias].sort((a, b) =>
          String(a.old_id).localeCompare(String(b.old_id)),
        );
        if (params.length === 2) {
          const [cid, lim] = params as [string, number];
          return sorted
            .filter((r) => String(r.old_id) > cid)
            .slice(0, lim) as T[];
        }
        if (params.length === 1) {
          return sorted.slice(0, Number(params[0])) as T[];
        }
        return sorted as T[];
      }
      const sorted = [...dataset.catalog_anime_id_alias].sort((a, b) =>
        `${a.updated_at}\u0000${a.old_id}`.localeCompare(
          `${b.updated_at}\u0000${b.old_id}`,
        ),
      );
      if (params.length >= 3) {
        const [cts, cid, lim] = params as [string, string, number];
        return sorted
          .filter(
            (r) =>
              String(r.updated_at) > cts ||
              (String(r.updated_at) === cts && String(r.old_id) > cid),
          )
          .slice(0, lim) as T[];
      }
      if (params.length === 1) {
        return sorted.slice(0, Number(params[0])) as T[];
      }
      return sorted as T[];
    }

    if (normalized.includes('FROM "catalog_anime"')) {
      if (normalized.includes("ANY($1") && Array.isArray(params[0])) {
        const idSet = new Set((params[0] as unknown[]).map(String));
        return dataset.catalog_anime.filter((r) => idSet.has(String(r.id))) as T[];
      }
      if (normalized.includes('ORDER BY "id" ASC')) {
        return [...dataset.catalog_anime].sort((a, b) =>
          String(a.id).localeCompare(String(b.id)),
        ) as T[];
      }
      const sorted = [...dataset.catalog_anime].sort((a, b) =>
        `${a.updatedAt}\u0000${a.id}`.localeCompare(`${b.updatedAt}\u0000${b.id}`),
      );
      if (params.length >= 3) {
        const [cts, cid, lim] = params as [string, string, number];
        return sorted
          .filter(
            (r) =>
              String(r.updatedAt) > cts ||
              (String(r.updatedAt) === cts && String(r.id) > cid),
          )
          .slice(0, lim) as T[];
      }
      if (params.length === 1) {
        return sorted.slice(0, Number(params[0])) as T[];
      }
      return sorted as T[];
    }

    if (normalized.includes('FROM "catalog_season"')) {
      if (normalized.includes("ANY($1") && Array.isArray(params[0])) {
        const idSet = new Set((params[0] as unknown[]).map(String));
        return dataset.catalog_season.filter((r) =>
          idSet.has(String(r.animeId)),
        ) as T[];
      }
      if (normalized.includes('ORDER BY "animeId" ASC, "number" ASC')) {
        const sorted = [...dataset.catalog_season].sort((a, b) => {
          const cmpAnime = String(a.animeId).localeCompare(String(b.animeId));
          return cmpAnime !== 0 ? cmpAnime : Number(a.number) - Number(b.number);
        });
        if (params.length === 3) {
          const [aid, num, lim] = params as [string, number, number];
          return sorted
            .filter(
              (r) =>
                String(r.animeId) > aid ||
                (String(r.animeId) === aid && Number(r.number) > num),
            )
            .slice(0, lim) as T[];
        }
        if (params.length === 1) {
          return sorted.slice(0, Number(params[0])) as T[];
        }
        return sorted as T[];
      }
      const sorted = [...dataset.catalog_season].sort((a, b) => {
        const ka = `${a.createdAt}\u0000${a.animeId}\u0000${String(a.number).padStart(6, "0")}`;
        const kb = `${b.createdAt}\u0000${b.animeId}\u0000${String(b.number).padStart(6, "0")}`;
        return ka.localeCompare(kb);
      });
      if (params.length >= 4) {
        const [cts, aid, num, lim] = params as [string, string, number, number];
        return sorted
          .filter(
            (r) =>
              String(r.createdAt) > cts ||
              (String(r.createdAt) === cts &&
                (String(r.animeId) > aid ||
                  (String(r.animeId) === aid && Number(r.number) > num))),
          )
          .slice(0, lim) as T[];
      }
      if (params.length === 1) {
        return sorted.slice(0, Number(params[0])) as T[];
      }
      return sorted as T[];
    }

    if (
      normalized.includes('FROM "catalog_episode"') &&
      !normalized.includes('FROM "episode_sources"')
    ) {
      if (normalized.includes("ANY($1") && Array.isArray(params[0])) {
        const idSet = new Set((params[0] as unknown[]).map(String));
        return dataset.catalog_episode.filter((r) =>
          idSet.has(String(r.id)),
        ) as T[];
      }
      if (normalized.includes('ORDER BY "id" ASC')) {
        return [...dataset.catalog_episode].sort((a, b) =>
          String(a.id).localeCompare(String(b.id)),
        ) as T[];
      }
      const sorted = [...dataset.catalog_episode].sort((a, b) =>
        `${a.updatedAt}\u0000${a.id}`.localeCompare(`${b.updatedAt}\u0000${b.id}`),
      );
      if (params.length >= 3) {
        const [cts, cid, lim] = params as [string, string, number];
        return sorted
          .filter(
            (r) =>
              String(r.updatedAt) > cts ||
              (String(r.updatedAt) === cts && String(r.id) > cid),
          )
          .slice(0, lim) as T[];
      }
      if (params.length === 1) {
        return sorted.slice(0, Number(params[0])) as T[];
      }
      return sorted as T[];
    }

    if (normalized.includes('FROM "episode_sources"')) {
      const epMap = new Map(
        dataset.catalog_episode.map((e) => [String(e.id), e]),
      );
      if (normalized.includes("ANY($1") && Array.isArray(params[0])) {
        const idSet = new Set((params[0] as unknown[]).map(String));
        return dataset.episode_sources.filter(
          (s) => epMap.has(String(s.episode_id)) && idSet.has(String(s.id)),
        ) as T[];
      }
      if (normalized.includes('ORDER BY "id" ASC')) {
        return [...dataset.episode_sources].sort((a, b) =>
          String(a.id).localeCompare(String(b.id)),
        ) as T[];
      }
      const pubMap = new Map(
        dataset.catalog_episode.map((e) => [String(e.id), Boolean(e.published)]),
      );
      const needsJoinPublished = normalized.includes('ce."published" = true');
      const eligible = needsJoinPublished
        ? dataset.episode_sources.filter((s) => pubMap.get(String(s.episode_id)) === true)
        : dataset.episode_sources;
      if (normalized.includes('ORDER BY es."id" ASC')) {
        const sorted = [...eligible].sort((a, b) =>
          String(a.id).localeCompare(String(b.id)),
        );
        if (params.length === 2) {
          const [cid, lim] = params as [string, number];
          return sorted
            .filter((r) => String(r.id) > cid)
            .slice(0, lim) as T[];
        }
        if (params.length === 1) {
          return sorted.slice(0, Number(params[0])) as T[];
        }
        return sorted as T[];
      }
      const computeSyncTs = (s: Record<string, unknown>) => {
        const ep = epMap.get(String(s.episode_id));
        const candidates = [
          s.created_at,
          s.last_checked_at,
          s.resolved_at,
          ep?.updatedAt,
        ]
          .filter((v): v is string => typeof v === "string" && v.length > 0)
          .sort();
        return candidates[candidates.length - 1] ?? String(s.created_at);
      };
      const sorted = [...eligible]
        .map((s): Record<string, unknown> => ({ ...s, sync_cursor_ts: computeSyncTs(s) }))
        .sort((a, b) =>
          `${a.sync_cursor_ts}\u0000${a.id}`.localeCompare(
            `${b.sync_cursor_ts}\u0000${b.id}`,
          ),
        );
      if (params.length >= 3) {
        const [cts, cid, lim] = params as [string, string, number];
        return sorted
          .filter(
            (r) =>
              String(r.sync_cursor_ts) > cts ||
              (String(r.sync_cursor_ts) === cts && String(r.id) > cid),
          )
          .slice(0, lim) as T[];
      }
      if (params.length === 1) {
        return sorted.slice(0, Number(params[0])) as T[];
      }
      return sorted as T[];
    }

    if (normalized.includes('FROM "anime_alias"')) {
      if (normalized.includes("ANY($1") && Array.isArray(params[0])) {
        const idSet = new Set((params[0] as unknown[]).map(String));
        return dataset.anime_alias.filter((r) =>
          idSet.has(String(r.anime_id)),
        ) as T[];
      }
      const sorted = [...dataset.anime_alias].sort((a, b) =>
        `${a.anime_id}\u0000${a.alias_norm}`.localeCompare(
          `${b.anime_id}\u0000${b.alias_norm}`,
        ),
      );
      if (params.length >= 3) {
        const [aid, anorm, lim] = params as [string, string, number];
        return sorted
          .filter(
            (r) =>
              String(r.anime_id) > aid ||
              (String(r.anime_id) === aid && String(r.alias_norm) > anorm),
          )
          .slice(0, lim) as T[];
      }
      if (params.length === 1) {
        return sorted.slice(0, Number(params[0])) as T[];
      }
      return sorted as T[];
    }

    throw new Error(`Unexpected SQL in T4.1 mock: ${normalized}`);
  };

  const sql = (async <T>(strings: TemplateStringsArray, ...values: unknown[]) => {
    let text = strings[0] ?? "";
    for (let i = 0; i < values.length; i += 1) {
      text += `$${i + 1}${strings[i + 1] ?? ""}`;
    }
    return run<T>(text, values);
  }) as unknown as Sql;
  sql.query = run;
  return { sql, getQueryCount: () => count, queries };
}

test("T4.1 (1): Atualização de temporada antiga (title e position, sem mudar createdAt) é detectada e sincronizada", async () => {
  const client = createMemoryClient();
  const { redis } = createMockRedis();
  const ds = createRealisticDataset();
  const { sql } = createT41MockNeonSql(ds);

  const first = await syncCatalogNeonToTurso({
    allowExecutionForTest: true,
    clientOverride: client,
    neonSql: sql,
    redisClient: redis,
  });
  assert.equal(first.ok, true);

  // Edita temporada antiga sem mexer em createdAt
  ds.catalog_season[0] = {
    ...ds.catalog_season[0]!,
    title: "Temporada 1 - Edição Especial",
    position: 9,
  };

  const second = await syncCatalogNeonToTurso({
    allowExecutionForTest: true,
    clientOverride: client,
    neonSql: sql,
    redisClient: redis,
  });
  assert.equal(second.ok, true);
  assert.equal(second.entities.catalog_season.updated, 1);

  const seasonRes = await client.execute({
    sql: `SELECT "title", "position", "createdAt" FROM "catalog_season" WHERE "animeId" = ? AND "number" = ?`,
    args: ["anime-b", 1],
  });
  assert.equal(
    (seasonRes.rows[0] as Record<string, unknown>).title,
    "Temporada 1 - Edição Especial",
  );
  assert.equal(Number((seasonRes.rows[0] as Record<string, unknown>).position), 9);

  const integrity = await compareNeonAndTursoCatalogIntegrity({
    neonSql: sql,
    clientOverride: client,
  });
  assert.equal(integrity.ok, true);
});

test("T4.1 (2 & 3): Atualizações em episode_sources (status, fail_count, priority, direct_url, page_url, resolved_at) inclusive sem mudar timestamps", async () => {
  const client = createMemoryClient();
  const { redis } = createMockRedis();
  const ds = createRealisticDataset();
  const { sql } = createT41MockNeonSql(ds);

  const init = await syncCatalogNeonToTurso({
    allowExecutionForTest: true,
    clientOverride: client,
    neonSql: sql,
    redisClient: redis,
  });
  assert.equal(init.ok, true);

  // Cenário 2: status + fail_count atualizado com last_checked_at novo (capturado na Fase 1 via GREATEST)
  ds.episode_sources[0] = {
    ...ds.episode_sources[0]!,
    status: "broken",
    fail_count: 3,
    last_checked_at: "2026-01-05T10:00:00.000Z",
  };
  // Cenário 3: priority e URLs atualizados SEM mudar timestamps (capturado na Fase 2/3)
  ds.episode_sources[1] = {
    ...ds.episode_sources[1]!,
    priority: 10,
    page_url: "https://player.example/src-b-2-v2",
    direct_url: "https://cdn.example/src-b-2-v2.m3u8",
  };

  const delta1 = await syncCatalogNeonToTurso({
    allowExecutionForTest: true,
    clientOverride: client,
    neonSql: sql,
    redisClient: redis,
  });
  assert.equal(delta1.ok, true);
  assert.equal(delta1.entities.episode_sources.updated, 2);

  // Cenário 3b: resolved_at + direct_url novos (Fase 1 incremental via GREATEST)
  ds.episode_sources[3] = {
    ...ds.episode_sources[3]!,
    priority: 99,
    direct_url: "https://cdn.example/src-c-1-resolved.m3u8",
    resolved_at: "2026-01-06T12:00:00.000Z",
  };

  const delta2 = await syncCatalogNeonToTurso({
    allowExecutionForTest: true,
    clientOverride: client,
    neonSql: sql,
    redisClient: redis,
  });
  assert.equal(delta2.ok, true);
  assert.equal(delta2.entities.episode_sources.updated, 1);

  // Sem includeBroken, src-b-1 (broken) é filtrado e src-b-2 (priority=10, nova URL) vira ativa
  const activeListB = await listTursoEpisodeSources("ep-b-1", undefined, {
    clientOverride: client,
  });
  assert.equal(activeListB.length, 1);
  assert.equal(activeListB[0]!.id, "src-b-2");
  assert.equal(activeListB[0]!.priority, 10);

  // Com includeBroken: true, src-b-1 aparece com status="broken" e failCount=3 em ordem priority ASC
  const allListB = await listTursoEpisodeSources(
    "ep-b-1",
    { includeBroken: true },
    { clientOverride: client },
  );
  assert.equal(allListB.length, 2);
  assert.equal(allListB[0]!.id, "src-b-1");
  assert.equal(allListB[0]!.status, "broken");
  assert.equal(allListB[0]!.failCount, 3);
  assert.equal(allListB[1]!.id, "src-b-2");
  assert.equal(allListB[1]!.priority, 10);

  const resolvedB = await resolveTursoEpisodeSource("ep-b-1", undefined, {
    clientOverride: client,
  });
  assert.equal(resolvedB.unavailable, false);
  assert.equal(resolvedB.directUrl, "https://cdn.example/src-b-2-v2.m3u8");
  assert.equal(resolvedB.iframeUrl, "https://player.example/src-b-2-v2");

  const resolvedC = await resolveTursoEpisodeSource("ep-c-1", undefined, {
    clientOverride: client,
  });
  assert.equal(resolvedC.unavailable, false);
  assert.equal(resolvedC.directUrl, "https://cdn.example/src-c-1-resolved.m3u8");
});

test("T4.1 (4): Publicação posterior de episódio cuja fonte já existia com created_at antigo sincroniza episódio e fonte", async () => {
  const client = createMemoryClient();
  const { redis } = createMockRedis();
  const ds = createRealisticDataset();
  const { sql } = createT41MockNeonSql(ds);

  await syncCatalogNeonToTurso({
    allowExecutionForTest: true,
    clientOverride: client,
    neonSql: sql,
    redisClient: redis,
  });

  // Antes da publicação: nem ep-b-draft nem src-b-draft existem no Turso
  assert.deepEqual(
    await listTursoEpisodeSources("ep-b-draft", undefined, { clientOverride: client }),
    [],
  );

  // Publica o episódio mantendo o created_at antigo da fonte (2026-01-01)
  ds.catalog_episode[1] = {
    ...ds.catalog_episode[1]!,
    published: true,
    publishedAt: "2026-01-10T00:00:00.000Z",
    updatedAt: "2026-01-10T00:00:00.000Z",
  };

  const syncAfterPublish = await syncCatalogNeonToTurso({
    allowExecutionForTest: true,
    clientOverride: client,
    neonSql: sql,
    redisClient: redis,
  });
  assert.equal(syncAfterPublish.ok, true);
  assert.equal(syncAfterPublish.entities.catalog_episode.inserted, 1);
  assert.equal(syncAfterPublish.entities.episode_sources.inserted, 1);

  const sourcesNow = await listTursoEpisodeSources("ep-b-draft", undefined, {
    clientOverride: client,
  });
  assert.equal(sourcesNow.length, 1);
  assert.equal(sourcesNow[0]!.id, "src-b-draft");
});

test("T4.1 (5 & 6): Inclusão de anime_alias com anime_id anterior ao cursor salvo e atualização de alias existente", async () => {
  const client = createMemoryClient();
  const { redis } = createMockRedis();
  const ds = createRealisticDataset();
  const { sql } = createT41MockNeonSql(ds);

  await syncCatalogNeonToTurso({
    allowExecutionForTest: true,
    clientOverride: client,
    neonSql: sql,
    redisClient: redis,
  });

  // Adiciona anime-a (lexicograficamente anterior a anime-b / anime-c) + alias anterior ao cursor
  ds.catalog_anime.push(makeAnime("anime-a", { updatedAt: "2026-01-10T00:00:00.000Z" }));
  ds.anime_alias.push({
    anime_id: "anime-a",
    alias: "Alias A Novo",
    alias_norm: "alias a novo",
  });
  // Atualiza texto de alias já sincronizado mantendo (anime_id, alias_norm)
  ds.anime_alias[0] = {
    ...ds.anime_alias[0]!,
    alias: "Alias B Renomeado",
  };

  const delta = await syncCatalogNeonToTurso({
    allowExecutionForTest: true,
    clientOverride: client,
    neonSql: sql,
    redisClient: redis,
  });
  assert.equal(delta.ok, true);
  assert.equal(delta.entities.anime_alias.inserted, 1);
  assert.equal(delta.entities.anime_alias.updated, 1);

  const integrity = await compareNeonAndTursoCatalogIntegrity({
    neonSql: sql,
    clientOverride: client,
  });
  assert.equal(integrity.entities.anime_alias.ok, true);
  assert.equal(integrity.ok, true);
});

test("T4.1 (7): Inclusão e atualização (com e sem updated_at) de catalog_anime_id_alias", async () => {
  const client = createMemoryClient();
  const { redis } = createMockRedis();
  const ds = createRealisticDataset();
  const { sql } = createT41MockNeonSql(ds);

  await syncCatalogNeonToTurso({
    allowExecutionForTest: true,
    clientOverride: client,
    neonSql: sql,
    redisClient: redis,
  });

  // Novo alias com old_id anterior e atualização silenciosa (sem avançar updated_at) no existente
  ds.catalog_anime_id_alias.push({
    old_id: "legacy-a",
    current_id: "anime-c",
    anilist_id: 1002,
    mal_id: 2002,
    kitsu_id: 3002,
    title_norm: "anime c",
    format: "TV",
    year: 2024,
    is_dubbed: true,
    episode_history: [{ ep: 1 }],
    archived_at: null,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-12T00:00:00.000Z",
  });
  ds.catalog_anime_id_alias[0] = {
    ...ds.catalog_anime_id_alias[0]!,
    current_id: "anime-c",
  };

  const delta = await syncCatalogNeonToTurso({
    allowExecutionForTest: true,
    clientOverride: client,
    neonSql: sql,
    redisClient: redis,
  });
  assert.equal(delta.ok, true);
  assert.equal(delta.entities.catalog_anime_id_alias.inserted, 1);
  assert.equal(delta.entities.catalog_anime_id_alias.updated, 1);

  const integrity = await compareNeonAndTursoCatalogIntegrity({
    neonSql: sql,
    clientOverride: client,
  });
  assert.equal(integrity.entities.catalog_anime_id_alias.ok, true);
  assert.equal(integrity.ok, true);
});

test("T4.1 (8): Exclusão física propagada nas 6 entidades em ordem segura de dependências, com integridade ok", async () => {
  const client = createMemoryClient();
  const { redis } = createMockRedis();
  const ds = createRealisticDataset();
  const { sql } = createT41MockNeonSql(ds);

  await syncCatalogNeonToTurso({
    allowExecutionForTest: true,
    clientOverride: client,
    neonSql: sql,
    redisClient: redis,
  });

  // Remove fisicamente 1 item de cada uma das 6 entidades no Neon
  ds.episode_sources = ds.episode_sources.filter((s) => s.id !== "src-b-2");
  ds.catalog_episode = ds.catalog_episode.filter((e) => e.id !== "ep-c-1");
  ds.episode_sources = ds.episode_sources.filter((s) => s.episode_id !== "ep-c-1");
  ds.catalog_season = ds.catalog_season.filter(
    (s) => !(s.animeId === "anime-c" && s.number === 1),
  );
  ds.anime_alias = ds.anime_alias.filter((a) => a.anime_id !== "anime-c");
  ds.catalog_anime_id_alias = ds.catalog_anime_id_alias.filter(
    (a) => a.old_id !== "legacy-b",
  );
  ds.catalog_anime = ds.catalog_anime.filter((a) => a.id !== "anime-c");

  const deleteSync = await syncCatalogNeonToTurso({
    allowExecutionForTest: true,
    batchSize: 2,
    clientOverride: client,
    neonSql: sql,
    redisClient: redis,
  });
  assert.equal(deleteSync.ok, true);
  assert.equal(deleteSync.entities.episode_sources.deleted, 2); // src-b-2 + src-c-1
  assert.equal(deleteSync.entities.catalog_episode.deleted, 1); // ep-c-1
  assert.equal(deleteSync.entities.catalog_season.deleted, 1); // anime-c:1
  assert.equal(deleteSync.entities.anime_alias.deleted, 1); // anime-c
  assert.equal(deleteSync.entities.catalog_anime_id_alias.deleted, 1); // legacy-b
  assert.equal(deleteSync.entities.catalog_anime.deleted, 1); // anime-c
  assert.equal(deleteSync.deleted, 7);

  const integrity = await compareNeonAndTursoCatalogIntegrity({
    neonSql: sql,
    clientOverride: client,
  });
  assert.equal(integrity.ok, true);
  assert.equal(integrity.orphans.totalTursoOrphans, 0);
});

test("T4.1 (9): Interrupção por budget e retomada segura na reconciliação sem reprocessar lotes anteriores", async () => {
  const client = createMemoryClient();
  const { redis } = createMockRedis();
  const ds: CatalogDataset = {
    catalog_anime: [makeAnime("a-1")],
    catalog_season: [
      { animeId: "a-1", number: 1, title: "S1", position: 1, createdAt: "2026-01-01T00:00:00.000Z" },
      { animeId: "a-1", number: 2, title: "S2", position: 2, createdAt: "2026-01-01T00:01:00.000Z" },
      { animeId: "a-1", number: 3, title: "S3", position: 3, createdAt: "2026-01-01T00:02:00.000Z" },
    ],
    catalog_episode: [],
    episode_sources: [],
    catalog_anime_id_alias: [],
    anime_alias: [],
  };
  const { sql } = createT41MockNeonSql(ds);

  await syncCatalogNeonToTurso({
    allowExecutionForTest: true,
    clientOverride: client,
    neonSql: sql,
    redisClient: redis,
  });

  // Altera S1 e S3 sem alterar createdAt
  ds.catalog_season[0] = { ...ds.catalog_season[0]!, title: "S1-Edited" };
  ds.catalog_season[2] = { ...ds.catalog_season[2]!, title: "S3-Edited" };

  // Execução limitada a 1 lote de reconciliação por entidade (lote 1: S1, S2 -> cursor para em S2)
  const run1 = await syncCatalogNeonToTurso({
    allowExecutionForTest: true,
    entities: ["catalog_season"],
    reconcileBatchSize: 2,
    reconcileMaxBatchesPerEntity: 1,
    reconcileDeletes: false,
    clientOverride: client,
    neonSql: sql,
    redisClient: redis,
  });
  assert.equal(run1.ok, true);
  assert.equal(run1.hasMorePending, true);
  assert.equal(run1.entities.catalog_season.updated, 1); // S1
  assert.equal(run1.entities.catalog_season.status, "partial");
  assert.ok(run1.entities.catalog_season.reconcileCursor?.includes('"number":2'));

  // Rastreia parâmetros na retomada para provar que retomou após S2 sem reler S1/S2
  const seenParams: unknown[][] = [];
  const tracedMock = createT41MockNeonSql(ds, {
    onQuery: (_sql, params) => {
      seenParams.push(params);
    },
  });

  const run2 = await syncCatalogNeonToTurso({
    allowExecutionForTest: true,
    entities: ["catalog_season"],
    reconcileBatchSize: 2,
    reconcileMaxBatchesPerEntity: 1,
    reconcileDeletes: false,
    clientOverride: client,
    neonSql: tracedMock.sql,
    redisClient: redis,
  });
  assert.equal(run2.ok, true);
  assert.equal(run2.hasMorePending, false);
  assert.equal(run2.entities.catalog_season.updated, 1); // S3
  assert.equal(run2.entities.catalog_season.reconcileCursor, null);
  // 1a consulta = Phase 1 delta, 2a consulta = Phase 2 retomada após number=2
  assert.equal(seenParams[1]?.[0], "a-1");
  assert.equal(seenParams[1]?.[1], 2);

  // Falha no lote 2 da reconciliação de exclusões deve preservar deleteCursor do lote 1 e retomar sem reler lote 1
  ds.catalog_season = ds.catalog_season.filter((s) => Number(s.number) === 2);
  let anyCalls = 0;
  const failBatch2Mock = createT41MockNeonSql(ds, {
    onQuery: (sqlText) => {
      if (sqlText.includes("ANY($1")) {
        anyCalls += 1;
        if (anyCalls === 2) {
          throw new Error("Transient failure on delete batch 2");
        }
      }
    },
  });

  const failedDeleteRun = await syncCatalogNeonToTurso({
    allowExecutionForTest: true,
    entities: ["catalog_season"],
    reconcileUpdates: false,
    reconcileBatchSize: 2,
    maxTransientRetries: 0,
    clientOverride: client,
    neonSql: failBatch2Mock.sql,
    redisClient: redis,
  });
  assert.equal(failedDeleteRun.ok, false);
  assert.equal(failedDeleteRun.entities.catalog_season.deleted, 1); // S1 deletado no lote 1
  assert.ok(failedDeleteRun.entities.catalog_season.deleteCursor?.includes('"number":2'));

  // Retomada após falha apaga S3 e conclui com deleteCursor = null
  const resumedDelete = await syncCatalogNeonToTurso({
    allowExecutionForTest: true,
    entities: ["catalog_season"],
    reconcileUpdates: false,
    reconcileBatchSize: 2,
    clientOverride: client,
    neonSql: sql,
    redisClient: redis,
  });
  assert.equal(resumedDelete.ok, true);
  assert.equal(resumedDelete.entities.catalog_season.deleted, 1); // S3 deletado na retomada
  assert.equal(resumedDelete.entities.catalog_season.deleteCursor, null);

  const seasonsAfterResume = await client.execute(
    `SELECT "number" FROM "catalog_season" ORDER BY "number" ASC`,
  );
  assert.deepEqual(
    seasonsAfterResume.rows.map((r) => Number((r as Record<string, unknown>).number)),
    [2],
  );
});

test("T4.1 (10): Falha ou resposta malformada do Neon durante reconciliação de exclusões aborta com 0 exclusões no Turso", async () => {
  const client = createMemoryClient();
  const { redis } = createMockRedis();
  const ds = createRealisticDataset();
  const healthyMock = createT41MockNeonSql(ds);

  await syncCatalogNeonToTurso({
    allowExecutionForTest: true,
    clientOverride: client,
    neonSql: healthyMock.sql,
    redisClient: redis,
  });

  const countBefore = await inspectTursoCatalogSchema({ clientOverride: client });

  // Caso A: Neon lança erro na query de verificação ANY($1)
  const errorMock = createT41MockNeonSql(ds, {
    onQuery: (sqlText) => {
      if (sqlText.includes("ANY($1")) {
        throw new Error(
          "Neon unavailable postgres://user:secret@ep-down.neon.tech/db",
        );
      }
    },
  });

  const failedRun = await syncCatalogNeonToTurso({
    allowExecutionForTest: true,
    reconcileUpdates: false,
    clientOverride: client,
    neonSql: errorMock.sql,
    redisClient: redis,
  });
  assert.equal(failedRun.ok, false);
  assert.equal(failedRun.deleted, 0);
  assert.ok(!JSON.stringify(failedRun.errors).includes("secret"));

  // Caso B: Neon retorna estrutura malformada (não array ou objeto sem chave) na verificação
  const malformedMock = createT41MockNeonSql(ds, {
    interceptResult: (sqlText) => {
      if (sqlText.includes("ANY($1")) {
        return [{ broken_row_without_id: true }];
      }
      return undefined;
    },
  });

  const malformedRun = await syncCatalogNeonToTurso({
    allowExecutionForTest: true,
    reconcileUpdates: false,
    clientOverride: client,
    neonSql: malformedMock.sql,
    redisClient: redis,
  });
  assert.equal(malformedRun.ok, false);
  assert.equal(malformedRun.deleted, 0);

  const countAfter = await inspectTursoCatalogSchema({ clientOverride: client });
  assert.deepEqual(countAfter.counts, countBefore.counts);
});

test("T4.1 (11 & 12): Falha no Upstash bloqueia antes do Neon; perda de lock antes da gravação aborta sem gravar no Turso", async () => {
  const client = createMemoryClient();
  const ds = createRealisticDataset();
  const { sql, getQueryCount } = createT41MockNeonSql(ds);

  // 11: Redis falha no SET -> zero consultas ao Neon
  const { redis: failingRedis } = createMockRedis({ failSet: true });
  const blocked = await syncCatalogNeonToTurso({
    allowExecutionForTest: true,
    clientOverride: client,
    neonSql: sql,
    redisClient: failingRedis,
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.reason, "redis_lock_unavailable");
  assert.equal(getQueryCount(), 0);

  // 12: Lock é perdido no redis.get logo após leitura do Neon e ANTES de gravar no Turso
  await ensureTursoCatalogSchema({ clientOverride: client });
  const { redis: stolenRedis } = createMockRedis({ loseLockOnGetCall: 1 });
  const aborted = await syncCatalogNeonToTurso({
    allowExecutionForTest: true,
    entities: ["catalog_anime"],
    clientOverride: client,
    neonSql: sql,
    redisClient: stolenRedis,
  });
  assert.equal(aborted.ok, false);
  assert.equal(aborted.lockLost, true);
  assert.equal(aborted.reason, "lock_lost");
  assert.equal(aborted.inserted, 0);

  const rows = await client.execute(`SELECT COUNT(*) AS total FROM "catalog_anime"`);
  assert.equal(Number((rows.rows[0] as Record<string, unknown>).total), 0);
});

test("T4.1 (13 & 14): Execução concorrente via Promise.all garante exclusão mútua e reexecução é 100% idempotente", async () => {
  const client = createMemoryClient();
  const { redis, store } = createMockRedis();
  const ds = createRealisticDataset();
  const { sql } = createT41MockNeonSql(ds, {
    onQuery: async () => {
      await new Promise((r) => setTimeout(r, 15));
    },
  });

  // 13: Dispara duas execuções em paralelo
  const [resA, resB] = await Promise.all([
    syncCatalogNeonToTurso({
      allowExecutionForTest: true,
      clientOverride: client,
      neonSql: sql,
      redisClient: redis,
    }),
    syncCatalogNeonToTurso({
      allowExecutionForTest: true,
      clientOverride: client,
      neonSql: sql,
      redisClient: redis,
    }),
  ]);

  const succeeded = [resA, resB].filter((r) => r.ok);
  const blocked = [resA, resB].filter((r) => r.blocked);
  assert.equal(succeeded.length, 1);
  assert.equal(blocked.length, 1);
  assert.equal(blocked[0]!.reason, "lock_already_held");
  assert.equal(store.has(TURSO_SYNC_LOCK_KEY), false);

  // 14: Reexecução limpa após ciclo completo deve ser totalmente idempotente
  const secondRun = await syncCatalogNeonToTurso({
    allowExecutionForTest: true,
    clientOverride: client,
    neonSql: sql,
    redisClient: redis,
  });
  assert.equal(secondRun.ok, true);
  assert.equal(secondRun.inserted, 0);
  assert.equal(secondRun.updated, 0);
  assert.equal(secondRun.deleted, 0);
});

test("T4.1 (15): Preservação de flags padrão, episódios não publicados, visibilidade pública e schema intacto (8 tabelas / 30 índices)", async () => {
  assert.equal(getConfiguredCatalogReadSource({}), "neon");
  assert.equal(isTursoCatalogReadEnabled({}), false);
  assert.equal(isTursoCatalogSyncEnabled({}), false);

  const client = createMemoryClient();
  const { redis } = createMockRedis();
  const ds = createRealisticDataset();
  const { sql } = createT41MockNeonSql(ds);

  await syncCatalogNeonToTurso({
    allowExecutionForTest: true,
    clientOverride: client,
    neonSql: sql,
    redisClient: redis,
  });

  const schema = await inspectTursoCatalogSchema({ clientOverride: client });
  assert.equal(schema.schemaValid, true);
  assert.equal(schema.searchMode, "legacy");
  assert.equal(schema.currentVersion, 3);
  assert.equal(schema.expectedVersion, 3);
  assert.equal(schema.latestVersion, LATEST_TURSO_CATALOG_SCHEMA_VERSION);
  assert.equal(schema.existingTables.length, 8);
  assert.ok(!schema.existingTables.includes("catalog_anime_fts"));
  assert.deepEqual(schema.missingSearchTables, ["catalog_anime_fts"]);
  assert.equal(schema.missingTriggers.length, 6);
  assert.deepEqual(schema.pendingMigrations, [
    { version: 4, name: "0004_turso_catalog_search_fts5" },
    { version: 5, name: "0005_turso_catalog_fts5_trigger_repair" },
    { version: 6, name: "0006_turso_catalog_show_in_recent" },
    { version: 7, name: "0007_turso_catalog_metadata" },
  ]);
  assert.equal(schema.existingIndexes.length, 30);

  // ep-b-draft nunca inserido; fontes de ocultos/arquivados/CN/blocklist não são expostas
  const draftCheck = await client.execute({
    sql: `SELECT COUNT(*) AS c FROM "catalog_episode" WHERE "id" = ?`,
    args: ["ep-b-draft"],
  });
  assert.equal(Number((draftCheck.rows[0] as Record<string, unknown>).c), 0);

  for (const blockedEp of [
    "ep-hidden-1",
    "ep-archived-1",
    "ep-cn-1",
    "ep-blocked-1",
  ]) {
    assert.deepEqual(
      await listTursoEpisodeSources(blockedEp, undefined, { clientOverride: client }),
      [],
    );
    assert.deepEqual(
      await resolveTursoEpisodeSource(blockedEp, undefined, { clientOverride: client }),
      { directUrl: null, iframeUrl: null, unavailable: true },
    );
  }

  // Despublicação posterior de ep-b-1 marca published=0 sem apagar e bloqueia exposição pública
  ds.catalog_episode[0] = {
    ...ds.catalog_episode[0]!,
    published: false,
    updatedAt: "2026-01-20T00:00:00.000Z",
  };

  const unpubRun = await syncCatalogNeonToTurso({
    allowExecutionForTest: true,
    clientOverride: client,
    neonSql: sql,
    redisClient: redis,
  });
  assert.equal(unpubRun.ok, true);
  assert.equal(unpubRun.entities.catalog_episode.updated, 1);
  assert.equal(unpubRun.deleted, 0);

  assert.deepEqual(
    await listTursoEpisodeSources("ep-b-1", undefined, { clientOverride: client }),
    [],
  );

  const integrity = await compareNeonAndTursoCatalogIntegrity({
    neonSql: sql,
    clientOverride: client,
  });
  assert.equal(integrity.ok, true);
});

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { createClient } from "@libsql/client/node";
import type { Client } from "@libsql/client/web";
import { AdminAuthError } from "./auth/admin.server.ts";
import { CrossSiteRequestError } from "./auth/isolation.server.ts";
import type { Sql } from "./db.ts";
import {
  TursoError,
  executeTursoCatalogBatch,
  executeTursoCatalogQuery,
  resetTursoCatalogClientForTests,
} from "./turso-catalog.ts";
import {
  assertTursoCatalogReadReady,
  getConfiguredCatalogReadSource,
  isTursoCatalogReadEnabled,
  isTursoCatalogSyncEnabled,
} from "./turso-catalog-config.ts";
import {
  LATEST_TURSO_CATALOG_SCHEMA_VERSION,
  TURSO_PUBLIC_CATALOG_TABLES,
  ensureTursoCatalogSchema,
  inspectTursoCatalogSchema,
} from "./turso-schema.server.ts";
import {
  TURSO_SYNC_LOCK_KEY,
  createTursoCatalogApiHandlers,
  getTursoCatalogDiagnostics,
  sanitizeSyncError,
  syncCatalogNeonToTurso,
  type TursoSyncRedisLike,
} from "./turso-sync.server.ts";

const openClients: Client[] = [];

function createMemoryTursoClient(): Client {
  const client = createClient({ url: ":memory:" }) as unknown as Client;
  openClients.push(client);
  return client;
}

afterEach(() => {
  resetTursoCatalogClientForTests();
  while (openClients.length > 0) {
    const c = openClients.pop();
    try {
      c?.close();
    } catch {
      // ignore close errors in tests
    }
  }
});

function createMockRedis(options?: {
  failSet?: boolean;
  loseLockOnRenew?: boolean;
}): {
  redis: TursoSyncRedisLike;
  store: Map<string, string>;
  calls: string[];
} {
  const store = new Map<string, string>();
  const calls: string[] = [];

  const redis: TursoSyncRedisLike = {
    async set(key, value, opts) {
      calls.push(`SET:${key}`);
      if (options?.failSet) {
        throw new Error("Redis SET connection error");
      }
      if (opts?.nx && store.has(key)) {
        return null;
      }
      store.set(key, value);
      return "OK";
    },
    async get(key) {
      calls.push(`GET:${key}`);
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
        if (options?.loseLockOnRenew) {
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

interface MockCatalogDataset {
  catalog_anime: Array<Record<string, unknown>>;
  catalog_season: Array<Record<string, unknown>>;
  catalog_episode: Array<Record<string, unknown>>;
  episode_sources: Array<Record<string, unknown>>;
  catalog_anime_id_alias: Array<Record<string, unknown>>;
  anime_alias: Array<Record<string, unknown>>;
}

function createBaseDataset(): MockCatalogDataset {
  return {
    catalog_anime: [
      {
        id: "anime-1",
        title: "Frieren: Beyond Journey's End",
        anilistId: 154587,
        malId: 52991,
        kitsuId: 46474,
        titleRomaji: "Sousou no Frieren",
        titleEnglish: "Frieren: Beyond Journey's End",
        titleNative: "葬送のフリーレン",
        cover: "https://cdn.example/frieren-cover.jpg",
        banner: "https://cdn.example/frieren-banner.jpg",
        synopsis: "Elf mage journey.",
        format: "TV",
        status: "FINISHED",
        episodesCount: 28,
        year: 2023,
        season: "FALL",
        genres: ["Adventure", "Drama", "Fantasy"],
        trailerId: "ZEkwCGJ3o7M",
        title_norm: "frieren: beyond journey's end",
        search_blob: "frieren sousou no frieren",
        hidden: false,
        score: 91,
        popularity: 450000,
        trending: 1200,
        archived_at: null,
        episode_history: [{ episode: 1, title: "The Journey's End" }],
        country_of_origin: "JP",
        duplicate_of_id: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-02T00:00:00.000Z",
      },
      {
        id: "anime-2",
        title: "Solo Leveling",
        anilistId: 151807,
        malId: 52299,
        kitsuId: 46200,
        titleRomaji: "Ore dake Level Up na Ken",
        titleEnglish: "Solo Leveling",
        titleNative: "俺だけレベルアップな件",
        cover: "https://cdn.example/solo-cover.jpg",
        banner: null,
        synopsis: "Weakest hunter.",
        format: "TV",
        status: "FINISHED",
        episodesCount: 12,
        year: 2024,
        season: "WINTER",
        genres: ["Action", "Fantasy"],
        trailerId: null,
        title_norm: "solo leveling",
        search_blob: "solo leveling ore dake",
        hidden: false,
        score: 84,
        popularity: 500000,
        trending: 2000,
        archived_at: null,
        episode_history: [],
        country_of_origin: "JP",
        duplicate_of_id: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-03T00:00:00.000Z",
      },
    ],
    catalog_season: [
      {
        animeId: "anime-1",
        number: 1,
        title: "Temporada 1",
        position: 0,
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      {
        animeId: "anime-2",
        number: 1,
        title: "Temporada 1",
        position: 0,
        createdAt: "2026-01-01T01:00:00.000Z",
      },
    ],
    catalog_episode: [
      {
        id: "ep-1",
        animeId: "anime-1",
        seasonNumber: 1,
        number: 1,
        title: "O Fim da Jornada",
        thumbnail: "https://cdn.example/ep1.jpg",
        duration: "24:00",
        synopsis: "Ep 1",
        videoUrl: "anitube22://sub/1001",
        videoUrl2: null,
        videoUrl3: null,
        videoUrl4: null,
        videoUrl5: null,
        hikari_player_episode_id: "hp-1",
        audio: "sub",
        opening_start_seconds: 90,
        opening_end_seconds: 180,
        badge_lancamento: true,
        badge_novo: false,
        badge_final: false,
        published: true,
        publishedAt: "2026-01-02T10:00:00.000Z",
        createdAt: "2026-01-02T10:00:00.000Z",
        updatedAt: "2026-01-02T10:00:00.000Z",
      },
      {
        id: "ep-2-draft",
        animeId: "anime-1",
        seasonNumber: 1,
        number: 2,
        title: "Rascunho não publicado",
        thumbnail: null,
        duration: null,
        synopsis: null,
        videoUrl: null,
        videoUrl2: null,
        videoUrl3: null,
        videoUrl4: null,
        videoUrl5: null,
        hikari_player_episode_id: null,
        audio: "sub",
        opening_start_seconds: null,
        opening_end_seconds: null,
        badge_lancamento: false,
        badge_novo: false,
        badge_final: false,
        published: false,
        publishedAt: null,
        createdAt: "2026-01-02T11:00:00.000Z",
        updatedAt: "2026-01-02T11:00:00.000Z",
      },
    ],
    episode_sources: [
      {
        id: "src-1",
        episode_id: "ep-1",
        provider: "anitube22",
        external_id: "1001",
        lang: "sub",
        quality: "1080p",
        priority: 0,
        status: "active",
        fail_count: 0,
        last_checked_at: "2026-01-02T10:05:00.000Z",
        name_path: "frieren-ep-1",
        url_path: "/frieren/1",
        img_url: null,
        page_url: null,
        direct_url: null,
        resolved_at: null,
        created_at: "2026-01-02T10:01:00.000Z",
      },
      {
        id: "src-draft-ep",
        episode_id: "ep-2-draft",
        provider: "anitube22",
        external_id: "1002",
        lang: "sub",
        quality: "1080p",
        priority: 0,
        status: "active",
        fail_count: 0,
        last_checked_at: null,
        name_path: "frieren-ep-2",
        url_path: "/frieren/2",
        img_url: null,
        page_url: null,
        direct_url: null,
        resolved_at: null,
        created_at: "2026-01-02T11:01:00.000Z",
      },
    ],
    catalog_anime_id_alias: [
      {
        old_id: "legacy-frieren-1",
        current_id: "anime-1",
        anilist_id: 154587,
        mal_id: 52991,
        kitsu_id: 46474,
        title_norm: "frieren",
        format: "TV",
        year: 2023,
        is_dubbed: false,
        episode_history: [],
        archived_at: null,
        created_at: "2026-01-01T00:00:00.000Z",
        updated_at: "2026-01-02T00:00:00.000Z",
      },
    ],
    anime_alias: [
      {
        anime_id: "anime-1",
        alias: "Sousou no Frieren",
        alias_norm: "sousou no frieren",
      },
    ],
  };
}

function createMockNeonSql(
  dataset: MockCatalogDataset,
  options?: {
    failOnCallIndex?: number;
    failureError?: Error;
    onQuery?: (text: string, params: unknown[]) => void;
  },
): { sql: Sql; getQueryCount: () => number } {
  let queryCount = 0;

  const query = async <T = Record<string, unknown>>(
    text: string,
    params: unknown[] = [],
  ): Promise<T[]> => {
    queryCount += 1;
    options?.onQuery?.(text, params);

    if (
      options?.failOnCallIndex !== undefined &&
      queryCount === options.failOnCallIndex
    ) {
      throw (
        options.failureError ??
        new Error(
          "Neon query failure postgres://user:pass@ep-secret.neon.tech/hikari?sslmode=require",
        )
      );
    }

    const normalized = text.replace(/\s+/g, " ").trim();

    if (normalized.includes('FROM "catalog_anime"')) {
      if (normalized.includes("ANY($1") && Array.isArray(params[0])) {
        const idSet = new Set((params[0] as unknown[]).map(String));
        return dataset.catalog_anime.filter((r) => idSet.has(String(r.id))) as T[];
      }
      let rows = [...dataset.catalog_anime].sort((a, b) => {
        const cmpTs = String(a.updatedAt).localeCompare(String(b.updatedAt));
        return cmpTs !== 0 ? cmpTs : String(a.id).localeCompare(String(b.id));
      });
      if (params.length === 3) {
        const [cursorTs, cursorId, limit] = params as [string, string, number];
        rows = rows.filter(
          (r) =>
            String(r.updatedAt) > cursorTs ||
            (String(r.updatedAt) === cursorTs && String(r.id) > cursorId),
        );
        return rows.slice(0, limit) as T[];
      }
      const [limit] = params as [number];
      return rows.slice(0, limit) as T[];
    }

    if (normalized.includes('FROM "catalog_season"')) {
      if (normalized.includes("ANY($1") && Array.isArray(params[0])) {
        const idSet = new Set((params[0] as unknown[]).map(String));
        return dataset.catalog_season.filter((r) =>
          idSet.has(String(r.animeId)),
        ) as T[];
      }
      if (normalized.includes('ORDER BY "animeId" ASC, "number" ASC')) {
        let rows = [...dataset.catalog_season].sort((a, b) => {
          const cmpAnime = String(a.animeId).localeCompare(String(b.animeId));
          return cmpAnime !== 0 ? cmpAnime : Number(a.number) - Number(b.number);
        });
        if (params.length === 3) {
          const [animeId, num, limit] = params as [string, number, number];
          rows = rows.filter(
            (r) =>
              String(r.animeId) > animeId ||
              (String(r.animeId) === animeId && Number(r.number) > num),
          );
          return rows.slice(0, limit) as T[];
        }
        const [limit] = params as [number];
        return rows.slice(0, limit) as T[];
      }
      let rows = [...dataset.catalog_season].sort((a, b) => {
        const cmpTs = String(a.createdAt).localeCompare(String(b.createdAt));
        if (cmpTs !== 0) return cmpTs;
        const cmpAnime = String(a.animeId).localeCompare(String(b.animeId));
        return cmpAnime !== 0
          ? cmpAnime
          : Number(a.number) - Number(b.number);
      });
      if (params.length === 4) {
        const [cursorTs, animeId, num, limit] = params as [
          string,
          string,
          number,
          number,
        ];
        rows = rows.filter(
          (r) =>
            String(r.createdAt) > cursorTs ||
            (String(r.createdAt) === cursorTs &&
              (String(r.animeId) > animeId ||
                (String(r.animeId) === animeId && Number(r.number) > num))),
        );
        return rows.slice(0, limit) as T[];
      }
      const [limit] = params as [number];
      return rows.slice(0, limit) as T[];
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
      let rows = [...dataset.catalog_episode].sort((a, b) => {
        const cmpTs = String(a.updatedAt).localeCompare(String(b.updatedAt));
        return cmpTs !== 0 ? cmpTs : String(a.id).localeCompare(String(b.id));
      });
      if (params.length === 3) {
        const [cursorTs, cursorId, limit] = params as [string, string, number];
        rows = rows.filter(
          (r) =>
            String(r.updatedAt) > cursorTs ||
            (String(r.updatedAt) === cursorTs && String(r.id) > cursorId),
        );
        return rows.slice(0, limit) as T[];
      }
      const [limit] = params as [number];
      return rows.slice(0, limit) as T[];
    }

    if (normalized.includes('FROM "episode_sources"')) {
      const epMap = new Map(
        dataset.catalog_episode.map((ep) => [String(ep.id), ep]),
      );
      if (normalized.includes("ANY($1") && Array.isArray(params[0])) {
        const idSet = new Set((params[0] as unknown[]).map(String));
        return dataset.episode_sources.filter(
          (s) => epMap.has(String(s.episode_id)) && idSet.has(String(s.id)),
        ) as T[];
      }
      const publishedEpIds = new Set(
        dataset.catalog_episode
          .filter((ep) => ep.published === true)
          .map((ep) => String(ep.id)),
      );
      if (normalized.includes('ORDER BY es."id" ASC')) {
        let rows = dataset.episode_sources
          .filter((s) => publishedEpIds.has(String(s.episode_id)))
          .sort((a, b) => String(a.id).localeCompare(String(b.id)));
        if (params.length === 2) {
          const [cursorId, limit] = params as [string, number];
          rows = rows.filter((r) => String(r.id) > cursorId);
          return rows.slice(0, limit) as T[];
        }
        const [limit] = params as [number];
        return rows.slice(0, limit) as T[];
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
      let rows = dataset.episode_sources
        .filter((s) => publishedEpIds.has(String(s.episode_id)))
        .map((s): Record<string, unknown> => ({ ...s, sync_cursor_ts: computeSyncTs(s) }))
        .sort((a, b) => {
          const cmpTs = String(a.sync_cursor_ts).localeCompare(
            String(b.sync_cursor_ts),
          );
          return cmpTs !== 0 ? cmpTs : String(a.id).localeCompare(String(b.id));
        });
      if (params.length === 3) {
        const [cursorTs, cursorId, limit] = params as [string, string, number];
        rows = rows.filter(
          (r) =>
            String(r.sync_cursor_ts) > cursorTs ||
            (String(r.sync_cursor_ts) === cursorTs && String(r.id) > cursorId),
        );
        return rows.slice(0, limit) as T[];
      }
      const [limit] = params as [number];
      return rows.slice(0, limit) as T[];
    }

    if (normalized.includes('FROM "catalog_anime_id_alias"')) {
      if (normalized.includes("ANY($1") && Array.isArray(params[0])) {
        const idSet = new Set((params[0] as unknown[]).map(String));
        return dataset.catalog_anime_id_alias.filter((r) =>
          idSet.has(String(r.old_id)),
        ) as T[];
      }
      if (normalized.includes('ORDER BY "old_id" ASC')) {
        let rows = [...dataset.catalog_anime_id_alias].sort((a, b) =>
          String(a.old_id).localeCompare(String(b.old_id)),
        );
        if (params.length === 2) {
          const [cursorId, limit] = params as [string, number];
          rows = rows.filter((r) => String(r.old_id) > cursorId);
          return rows.slice(0, limit) as T[];
        }
        const [limit] = params as [number];
        return rows.slice(0, limit) as T[];
      }
      let rows = [...dataset.catalog_anime_id_alias].sort((a, b) => {
        const cmpTs = String(a.updated_at).localeCompare(
          String(b.updated_at),
        );
        return cmpTs !== 0
          ? cmpTs
          : String(a.old_id).localeCompare(String(b.old_id));
      });
      if (params.length === 3) {
        const [cursorTs, cursorId, limit] = params as [string, string, number];
        rows = rows.filter(
          (r) =>
            String(r.updated_at) > cursorTs ||
            (String(r.updated_at) === cursorTs && String(r.old_id) > cursorId),
        );
        return rows.slice(0, limit) as T[];
      }
      const [limit] = params as [number];
      return rows.slice(0, limit) as T[];
    }

    if (normalized.includes('FROM "anime_alias"')) {
      if (normalized.includes("ANY($1") && Array.isArray(params[0])) {
        const idSet = new Set((params[0] as unknown[]).map(String));
        return dataset.anime_alias.filter((r) =>
          idSet.has(String(r.anime_id)),
        ) as T[];
      }
      let rows = [...dataset.anime_alias].sort((a, b) => {
        const cmpAnime = String(a.anime_id).localeCompare(String(b.anime_id));
        return cmpAnime !== 0
          ? cmpAnime
          : String(a.alias_norm).localeCompare(String(b.alias_norm));
      });
      if (params.length === 3) {
        const [animeId, aliasNorm, limit] = params as [string, string, number];
        rows = rows.filter(
          (r) =>
            String(r.anime_id) > animeId ||
            (String(r.anime_id) === animeId &&
              String(r.alias_norm) > aliasNorm),
        );
        return rows.slice(0, limit) as T[];
      }
      const [limit] = params as [number];
      return rows.slice(0, limit) as T[];
    }

    return [];
  };

  const sql = (async <T = Record<string, unknown>>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<T[]> => {
    let text = strings[0] ?? "";
    for (let i = 0; i < values.length; i += 1) {
      text += `$${i + 1}${strings[i + 1] ?? ""}`;
    }
    return query<T>(text, values);
  }) as unknown as Sql;
  sql.query = query;

  return { sql, getQueryCount: () => queryCount };
}

test("1. Feature flags keep Neon as read source and sync disabled by default without fallback", () => {
  assert.equal(getConfiguredCatalogReadSource({}), "neon");
  assert.equal(isTursoCatalogReadEnabled({}), false);
  assert.equal(isTursoCatalogSyncEnabled({}), false);

  // Ready check passes when read source is neon
  assert.doesNotThrow(() => assertTursoCatalogReadReady({}));

  // When read source is switched to turso without credentials, throws CONFIG_ERROR (no fallback to Neon)
  assert.equal(
    getConfiguredCatalogReadSource({ HIKARI_CATALOG_READ_SOURCE: "turso" }),
    "turso",
  );
  assert.equal(
    isTursoCatalogReadEnabled({ HIKARI_CATALOG_READ_SOURCE: "turso" }),
    true,
  );
  assert.throws(
    () =>
      assertTursoCatalogReadReady({ HIKARI_CATALOG_READ_SOURCE: "turso" }),
    (err: unknown) => err instanceof TursoError && err.code === "CONFIG_ERROR",
  );

  // Sync only enables when TURSO_CATALOG_SYNC_ENABLED === "true"
  assert.equal(
    isTursoCatalogSyncEnabled({ TURSO_CATALOG_SYNC_ENABLED: "false" }),
    false,
  );
  assert.equal(
    isTursoCatalogSyncEnabled({ TURSO_CATALOG_SYNC_ENABLED: "true" }),
    true,
  );
});

test("1b. isTursoCatalogSyncEnabled enforces precedence (TURSO_CATALOG_SYNC_ENABLED > HIKARI_CATALOG_WRITE_SYNC > HIKARI_ENABLE_TURSO_SYNC), explicit false, and avoids implicit enablement", async () => {
  // Missing / empty sync flags stay disabled even when Turso read mode + credentials are configured
  const tursoReadEnv = {
    HIKARI_CATALOG_READ_SOURCE: "turso",
    TURSO_CATALOG_DATABASE_URL: "libsql://example-db.turso.io",
    TURSO_CATALOG_AUTH_TOKEN: "token-placeholder",
  };
  assert.equal(isTursoCatalogSyncEnabled(tursoReadEnv), false);
  assert.equal(
    isTursoCatalogSyncEnabled({
      ...tursoReadEnv,
      TURSO_CATALOG_SYNC_ENABLED: "",
      HIKARI_CATALOG_WRITE_SYNC: "   ",
      HIKARI_ENABLE_TURSO_SYNC: undefined,
    }),
    false,
  );

  // Explicit false / 0 / no / unrecognized values block sync even when Turso read is enabled
  for (const falsy of ["false", "FALSE", "0", "no", "disabled", "invalid"]) {
    assert.equal(
      isTursoCatalogSyncEnabled({
        ...tursoReadEnv,
        TURSO_CATALOG_SYNC_ENABLED: falsy,
      }),
      false,
    );
    assert.equal(
      isTursoCatalogSyncEnabled({
        ...tursoReadEnv,
        HIKARI_CATALOG_WRITE_SYNC: falsy,
      }),
      false,
    );
    assert.equal(
      isTursoCatalogSyncEnabled({
        ...tursoReadEnv,
        HIKARI_ENABLE_TURSO_SYNC: falsy,
      }),
      false,
    );
  }

  // Truthy values on primary flag
  for (const truthy of ["true", "TRUE", " 1 ", "Yes"]) {
    assert.equal(
      isTursoCatalogSyncEnabled({ TURSO_CATALOG_SYNC_ENABLED: truthy }),
      true,
    );
  }

  // Legacy aliases still work when higher-precedence variables are absent or empty
  assert.equal(
    isTursoCatalogSyncEnabled({ HIKARI_CATALOG_WRITE_SYNC: "true" }),
    true,
  );
  assert.equal(
    isTursoCatalogSyncEnabled({
      TURSO_CATALOG_SYNC_ENABLED: "",
      HIKARI_CATALOG_WRITE_SYNC: "true",
    }),
    true,
  );
  assert.equal(
    isTursoCatalogSyncEnabled({ HIKARI_ENABLE_TURSO_SYNC: "true" }),
    true,
  );
  assert.equal(
    isTursoCatalogSyncEnabled({
      TURSO_CATALOG_SYNC_ENABLED: "",
      HIKARI_CATALOG_WRITE_SYNC: "  ",
      HIKARI_ENABLE_TURSO_SYNC: "1",
    }),
    true,
  );

  // Strict precedence: TURSO_CATALOG_SYNC_ENABLED overrides both legacy variables
  assert.equal(
    isTursoCatalogSyncEnabled({
      ...tursoReadEnv,
      TURSO_CATALOG_SYNC_ENABLED: "false",
      HIKARI_CATALOG_WRITE_SYNC: "true",
      HIKARI_ENABLE_TURSO_SYNC: "true",
    }),
    false,
  );
  assert.equal(
    isTursoCatalogSyncEnabled({
      TURSO_CATALOG_SYNC_ENABLED: "true",
      HIKARI_CATALOG_WRITE_SYNC: "false",
      HIKARI_ENABLE_TURSO_SYNC: "false",
    }),
    true,
  );

  // Strict precedence: HIKARI_CATALOG_WRITE_SYNC overrides HIKARI_ENABLE_TURSO_SYNC when primary is absent
  assert.equal(
    isTursoCatalogSyncEnabled({
      ...tursoReadEnv,
      HIKARI_CATALOG_WRITE_SYNC: "false",
      HIKARI_ENABLE_TURSO_SYNC: "true",
    }),
    false,
  );
  assert.equal(
    isTursoCatalogSyncEnabled({
      HIKARI_CATALOG_WRITE_SYNC: "true",
      HIKARI_ENABLE_TURSO_SYNC: "false",
    }),
    true,
  );

  // Unrecognized non-empty value on higher-precedence variable fails closed and blocks legacy fallback
  assert.equal(
    isTursoCatalogSyncEnabled({
      TURSO_CATALOG_SYNC_ENABLED: "maybe",
      HIKARI_CATALOG_WRITE_SYNC: "true",
      HIKARI_ENABLE_TURSO_SYNC: "true",
    }),
    false,
  );

  // Sync runner blocks when TURSO_CATALOG_SYNC_ENABLED="false" even with read=turso and legacy=true
  const client = createMemoryTursoClient();
  const dataset = createBaseDataset();
  const { sql, getQueryCount } = createMockNeonSql(dataset);
  const { redis } = createMockRedis();

  const blockedRes = await syncCatalogNeonToTurso({
    envOverride: {
      ...tursoReadEnv,
      TURSO_CATALOG_SYNC_ENABLED: "false",
      HIKARI_CATALOG_WRITE_SYNC: "true",
      HIKARI_ENABLE_TURSO_SYNC: "true",
    },
    clientOverride: client,
    neonSql: sql,
    redisClient: redis,
  });
  assert.equal(blockedRes.ok, false);
  assert.equal(blockedRes.blocked, true);
  assert.equal(blockedRes.reason, "sync_disabled");
  assert.equal(getQueryCount(), 0);
  assert.match(blockedRes.errors[0] ?? "", /TURSO_CATALOG_SYNC_ENABLED/);

  // Sync runner blocks with turso_unconfigured when flag is true but Turso credentials/client are absent
  const unconfiguredRes = await syncCatalogNeonToTurso({
    envOverride: {
      TURSO_CATALOG_SYNC_ENABLED: "true",
    },
    neonSql: sql,
    redisClient: redis,
  });
  assert.equal(unconfiguredRes.ok, false);
  assert.equal(unconfiguredRes.blocked, true);
  assert.equal(unconfiguredRes.reason, "turso_unconfigured");
  assert.equal(getQueryCount(), 0);

  // Sync runner proceeds when TURSO_CATALOG_SYNC_ENABLED="true" and clientOverride is provided
  const enabledRes = await syncCatalogNeonToTurso({
    envOverride: {
      TURSO_CATALOG_SYNC_ENABLED: "true",
    },
    clientOverride: client,
    neonSql: sql,
    redisClient: redis,
  });
  assert.equal(enabledRes.ok, true);
  assert.equal(enabledRes.blocked, false);

  // Diagnostics accurately reflect syncEnabled under precedence
  const diagDisabled = await getTursoCatalogDiagnostics({
    envOverride: {
      ...tursoReadEnv,
      TURSO_CATALOG_SYNC_ENABLED: "false",
      HIKARI_CATALOG_WRITE_SYNC: "true",
    },
    clientOverride: client,
    redisClient: redis,
  });
  assert.equal(diagDisabled.readSource, "turso");
  assert.equal(diagDisabled.syncEnabled, false);

  const diagEnabled = await getTursoCatalogDiagnostics({
    envOverride: {
      TURSO_CATALOG_SYNC_ENABLED: "true",
    },
    clientOverride: client,
    redisClient: redis,
  });
  assert.equal(diagEnabled.syncEnabled, true);
});

test("2. Versioned Turso schema applies idempotently and excludes private/auth tables and columns", async () => {
  const client = createMemoryTursoClient();

  const first = await ensureTursoCatalogSchema({ clientOverride: client });
  assert.deepEqual(first.appliedVersions, [1, 2, 3, 4, 5, 6, 7]);
  assert.equal(first.currentVersion, LATEST_TURSO_CATALOG_SCHEMA_VERSION);
  assert.equal(first.alreadyUpToDate, false);

  // Second run is strictly idempotent
  const second = await ensureTursoCatalogSchema({ clientOverride: client });
  assert.deepEqual(second.appliedVersions, []);
  assert.equal(second.alreadyUpToDate, true);

  const inspection = await inspectTursoCatalogSchema({ clientOverride: client });
  assert.equal(inspection.schemaValid, true);
  assert.deepEqual(inspection.missingTables, []);
  for (const tbl of TURSO_PUBLIC_CATALOG_TABLES) {
    assert.ok(inspection.existingTables.includes(tbl));
  }

  // Verify no private/auth tables exist
  for (const forbidden of [
    "user",
    "session",
    "account",
    "profile",
    "user_favorite",
    "comment",
    "notification",
    "admin_settings",
  ]) {
    assert.ok(!inspection.existingTables.includes(forbidden));
  }

  // Verify authorId is NOT in catalog_episode and manual_fields is NOT in catalog_anime
  const epCols = await executeTursoCatalogQuery(
    `PRAGMA table_info("catalog_episode")`,
    [],
    { clientOverride: client },
  );
  assert.ok(
    !epCols.rows.some((r) => (r as Record<string, unknown>).name === "authorId"),
  );

  const animeCols = await executeTursoCatalogQuery(
    `PRAGMA table_info("catalog_anime")`,
    [],
    { clientOverride: client },
  );
  assert.ok(
    !animeCols.rows.some(
      (r) => (r as Record<string, unknown>).name === "manual_fields",
    ),
  );
});

test("3. Sync is strictly blocked by default in Etapa T1 with zero Neon queries", async () => {
  const client = createMemoryTursoClient();
  const dataset = createBaseDataset();
  const { sql, getQueryCount } = createMockNeonSql(dataset);
  const { redis } = createMockRedis();

  const res = await syncCatalogNeonToTurso({
    envOverride: {}, // TURSO_CATALOG_SYNC_ENABLED unset
    clientOverride: client,
    neonSql: sql,
    redisClient: redis,
  });

  assert.equal(res.ok, false);
  assert.equal(res.blocked, true);
  assert.equal(res.reason, "sync_disabled");
  assert.equal(getQueryCount(), 0);
});

test("4. Incremental sync performs idempotent upserts, skips unchanged rows, and filters unpublished episodes safely", async () => {
  const client = createMemoryTursoClient();
  const dataset = createBaseDataset();
  const { sql } = createMockNeonSql(dataset);
  const { redis } = createMockRedis();

  // First sync
  const firstRun = await syncCatalogNeonToTurso({
    allowExecutionForTest: true,
    clientOverride: client,
    neonSql: sql,
    redisClient: redis,
  });

  assert.equal(firstRun.ok, true);
  assert.equal(firstRun.blocked, false);
  assert.equal(firstRun.lockAcquired, true);
  // 2 animes + 2 seasons + 1 published ep + 1 source (draft source excluded) + 1 id alias + 1 alias = 8 inserted
  assert.equal(firstRun.inserted, 8);
  assert.equal(firstRun.updated, 0);
  // 1 unpublished episode skipped
  assert.equal(firstRun.skipped, 1);

  const inspectAfterFirst = await inspectTursoCatalogSchema({
    clientOverride: client,
  });
  assert.equal(inspectAfterFirst.counts.catalog_anime, 2);
  assert.equal(inspectAfterFirst.counts.catalog_season, 2);
  assert.equal(inspectAfterFirst.counts.catalog_episode, 1);
  assert.equal(inspectAfterFirst.counts.episode_sources, 1);
  assert.equal(inspectAfterFirst.counts.catalog_anime_id_alias, 1);
  assert.equal(inspectAfterFirst.counts.anime_alias, 1);

  // Full re-run with resetCursor should skip all unchanged published rows without duplicating or rewriting
  const rerun = await syncCatalogNeonToTurso({
    allowExecutionForTest: true,
    resetCursor: true,
    clientOverride: client,
    neonSql: sql,
    redisClient: redis,
  });

  assert.equal(rerun.ok, true);
  assert.equal(rerun.inserted, 0);
  assert.equal(rerun.updated, 0);
  assert.equal(rerun.skipped, 9); // 8 existing unchanged + 1 unpublished skipped

  // Unpublish ep-1 and archive anime-2 in Neon -> Turso updates soft flags without deleting
  dataset.catalog_episode[0] = {
    ...dataset.catalog_episode[0]!,
    published: false,
    updatedAt: "2026-01-04T00:00:00.000Z",
  };
  dataset.catalog_anime[1] = {
    ...dataset.catalog_anime[1]!,
    hidden: true,
    archived_at: "2026-01-04T00:00:00.000Z",
    updatedAt: "2026-01-04T00:00:00.000Z",
  };

  const deltaRun = await syncCatalogNeonToTurso({
    allowExecutionForTest: true,
    clientOverride: client,
    neonSql: sql,
    redisClient: redis,
  });

  assert.equal(deltaRun.ok, true);
  assert.equal(deltaRun.inserted, 0);
  assert.equal(deltaRun.updated, 2);

  const ep1Row = await executeTursoCatalogQuery(
    `SELECT "published" FROM "catalog_episode" WHERE "id" = 'ep-1'`,
    [],
    { clientOverride: client },
  );
  assert.equal(Number((ep1Row.rows[0] as Record<string, unknown>).published), 0);

  const anime2Row = await executeTursoCatalogQuery(
    `SELECT "hidden", "archived_at" FROM "catalog_anime" WHERE "id" = 'anime-2'`,
    [],
    { clientOverride: client },
  );
  assert.equal(
    Number((anime2Row.rows[0] as Record<string, unknown>).hidden),
    1,
  );
  assert.equal(
    (anime2Row.rows[0] as Record<string, unknown>).archived_at,
    "2026-01-04T00:00:00.000Z",
  );
});

test("5. Batching and cursor resumption recover cleanly after mid-run failure without reprocessing committed batches", async () => {
  const client = createMemoryTursoClient();
  const dataset = createBaseDataset();
  // Add a 3rd and 4th anime so batchSize=2 spans 2 batches for catalog_anime
  dataset.catalog_anime.push(
    {
      id: "anime-3",
      title: "Dandadan",
      anilistId: 171018,
      malId: 57334,
      kitsuId: null,
      titleRomaji: "Dandadan",
      titleEnglish: "DAN DA DAN",
      titleNative: "ダンダダン",
      cover: null,
      banner: null,
      synopsis: null,
      format: "TV",
      status: "RELEASING",
      episodesCount: 12,
      year: 2024,
      season: "FALL",
      genres: ["Action"],
      trailerId: null,
      title_norm: "dandadan",
      search_blob: "dandadan",
      hidden: false,
      score: 85,
      popularity: 300000,
      trending: 1500,
      archived_at: null,
      episode_history: [],
      country_of_origin: "JP",
      duplicate_of_id: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-04T00:00:00.000Z",
    },
    {
      id: "anime-4",
      title: "Dungeon Meshi",
      anilistId: 153518,
      malId: 52701,
      kitsuId: null,
      titleRomaji: "Dungeon Meshi",
      titleEnglish: "Delicious in Dungeon",
      titleNative: "ダンジョン飯",
      cover: null,
      banner: null,
      synopsis: null,
      format: "TV",
      status: "FINISHED",
      episodesCount: 24,
      year: 2024,
      season: "WINTER",
      genres: ["Comedy", "Fantasy"],
      trailerId: null,
      title_norm: "dungeon meshi",
      search_blob: "dungeon meshi",
      hidden: false,
      score: 86,
      popularity: 310000,
      trending: 900,
      archived_at: null,
      episode_history: [],
      country_of_origin: "JP",
      duplicate_of_id: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-05T00:00:00.000Z",
    },
  );

  // Fail on batch 2 of catalog_anime (after batch 1 + its 6 metadata queries) with a secret-containing error
  const failingMock = createMockNeonSql(dataset, {
    failOnCallIndex: 8,
    failureError: new Error(
      "Connection dropped to postgres://admin:supersecret@ep-x.neon.tech/hikari",
    ),
  });
  const { redis } = createMockRedis();

  const failedRun = await syncCatalogNeonToTurso({
    allowExecutionForTest: true,
    batchSize: 2,
    entities: ["catalog_anime"],
    clientOverride: client,
    neonSql: failingMock.sql,
    redisClient: redis,
  });

  assert.equal(failedRun.ok, false);
  assert.equal(failedRun.batchesProcessed, 1);
  assert.equal(failedRun.inserted, 2);
  assert.equal(failedRun.failed, 1);
  assert.equal(failedRun.entities.catalog_anime.status, "failed");
  // Secret URL must be redacted
  assert.ok(!JSON.stringify(failedRun.errors).includes("supersecret"));
  assert.ok(!JSON.stringify(failedRun.errors).includes("ep-x.neon.tech"));
  assert.ok(JSON.stringify(failedRun.errors).includes("[REDACTED_URL]"));

  // Resume with healthy mock; track queries to ensure batch 1 is NOT re-fetched from offset 0
  const queriedParams: unknown[][] = [];
  const healthyMock = createMockNeonSql(dataset, {
    onQuery: (_text, params) => queriedParams.push(params),
  });

  const resumedRun = await syncCatalogNeonToTurso({
    allowExecutionForTest: true,
    batchSize: 2,
    entities: ["catalog_anime"],
    clientOverride: client,
    neonSql: healthyMock.sql,
    redisClient: redis,
  });

  assert.equal(resumedRun.ok, true);
  assert.equal(resumedRun.inserted, 2); // Only anime-3 and anime-4 inserted
  assert.equal(resumedRun.skipped, 0);
  // First resume query used saved cursor (updatedAt, id) from anime-2!
  assert.equal(queriedParams[0]?.[0], "2026-01-03T00:00:00.000Z");
  assert.equal(queriedParams[0]?.[1], "anime-2");

  const finalInspect = await inspectTursoCatalogSchema({
    clientOverride: client,
  });
  assert.equal(finalInspect.counts.catalog_anime, 4);
});

test("6. Distributed Redis lock blocks unavailable Redis, concurrent syncs, renews long runs, and aborts on lock loss", async () => {
  const client = createMemoryTursoClient();
  const dataset = createBaseDataset();
  const { sql, getQueryCount } = createMockNeonSql(dataset);

  // A) Redis missing -> blocked before touching Neon
  const noRedis = await syncCatalogNeonToTurso({
    allowExecutionForTest: true,
    clientOverride: client,
    neonSql: sql,
    redisClient: null,
  });
  assert.equal(noRedis.ok, false);
  assert.equal(noRedis.blocked, true);
  assert.equal(noRedis.reason, "redis_lock_unavailable");
  assert.equal(getQueryCount(), 0);

  // B) Lock already held -> blocked before touching Neon
  const { redis, store } = createMockRedis();
  store.set(TURSO_SYNC_LOCK_KEY, "other-worker-token");

  const concurrent = await syncCatalogNeonToTurso({
    allowExecutionForTest: true,
    clientOverride: client,
    neonSql: sql,
    redisClient: redis,
  });
  assert.equal(concurrent.ok, false);
  assert.equal(concurrent.blocked, true);
  assert.equal(concurrent.reason, "lock_already_held");
  assert.equal(getQueryCount(), 0);
  // Other worker's lock token must remain intact!
  assert.equal(store.get(TURSO_SYNC_LOCK_KEY), "other-worker-token");

  // C) Lock renewal during multi-batch run when clock advances past threshold
  store.delete(TURSO_SYNC_LOCK_KEY);
  let tick = 10_000;
  const renewed = await syncCatalogNeonToTurso({
    allowExecutionForTest: true,
    batchSize: 1,
    entities: ["catalog_anime"],
    lockTtlSeconds: 10,
    lockRenewThresholdMs: 500,
    now: () => {
      tick += 1000;
      return tick;
    },
    clientOverride: client,
    neonSql: sql,
    redisClient: redis,
  });
  assert.equal(renewed.ok, true);
  assert.ok(renewed.lockRenewals >= 1);
  // Lock is released at end
  assert.equal(store.has(TURSO_SYNC_LOCK_KEY), false);

  // D) Lock expiration / loss during execution triggers controlled abort
  const { redis: expiringRedis } = createMockRedis({ loseLockOnRenew: true });
  let tickLoss = 20_000;
  const lostRun = await syncCatalogNeonToTurso({
    allowExecutionForTest: true,
    batchSize: 1,
    entities: ["catalog_anime"],
    lockTtlSeconds: 10,
    lockRenewThresholdMs: 500,
    now: () => {
      tickLoss += 1000;
      return tickLoss;
    },
    clientOverride: client,
    neonSql: sql,
    redisClient: expiringRedis,
  });
  assert.equal(lostRun.ok, false);
  assert.equal(lostRun.lockLost, true);
  assert.equal(lostRun.reason, "lock_lost");
});

test("7. Protected admin route /api/admin/turso-catalog enforces auth, CSRF, input validation, and blocks POST sync by default", async () => {
  const client = createMemoryTursoClient();
  await ensureTursoCatalogSchema({ clientOverride: client });
  const { redis } = createMockRedis();

  // Unauthenticated GET -> 401
  const unauthHandlers = createTursoCatalogApiHandlers({
    checkSameSite: () => {},
    verifyAdmin: async () => {
      throw new AdminAuthError("Não autenticado.", 401);
    },
  });
  const res401 = await unauthHandlers.GET(
    new Request("https://hikaritv.cc.cd/api/admin/turso-catalog"),
  );
  assert.equal(res401.status, 401);

  // Non-admin GET -> 403
  const nonAdminHandlers = createTursoCatalogApiHandlers({
    checkSameSite: () => {},
    verifyAdmin: async () => {
      throw new AdminAuthError("Acesso restrito.", 403);
    },
  });
  const res403 = await nonAdminHandlers.GET(
    new Request("https://hikaritv.cc.cd/api/admin/turso-catalog"),
  );
  assert.equal(res403.status, 403);

  // Cross-site request -> 403
  const crossSiteHandlers = createTursoCatalogApiHandlers({
    checkSameSite: () => {
      throw new CrossSiteRequestError();
    },
  });
  const resCsrf = await crossSiteHandlers.POST(
    new Request("https://hikaritv.cc.cd/api/admin/turso-catalog", {
      method: "POST",
    }),
  );
  assert.equal(resCsrf.status, 403);

  // Authenticated admin GET -> 200 safe diagnostics with neonTouched=false and no secrets
  let syncCalls = 0;
  const adminHandlers = createTursoCatalogApiHandlers({
    checkSameSite: () => {},
    verifyAdmin: async () => ({
      id: "admin-1",
      email: "admin@hikaritv.cc.cd",
      role: "admin",
    }),
    getDiagnostics: () =>
      getTursoCatalogDiagnostics({
        envOverride: {
          TURSO_CATALOG_DATABASE_URL: "libsql://secret-host.turso.io",
          TURSO_CATALOG_AUTH_TOKEN: "super-secret-jwt-token",
        },
        clientOverride: client,
        redisClient: redis,
      }),
    runSync: async () => {
      syncCalls += 1;
      throw new Error("Should not run when disabled");
    },
    isSyncEnabled: () => false,
  });

  const diagRes = await adminHandlers.GET(
    new Request("https://hikaritv.cc.cd/api/admin/turso-catalog", {
      headers: { host: "hikaritv.cc.cd" },
    }),
  );
  assert.equal(diagRes.status, 200);
  assert.ok(diagRes.headers.get("cache-control")?.includes("no-store"));
  const diagJson = (await diagRes.json()) as Record<string, unknown>;
  const diagBodyText = JSON.stringify(diagJson);
  assert.ok(!diagBodyText.includes("secret-host.turso.io"));
  assert.ok(!diagBodyText.includes("super-secret-jwt-token"));
  assert.equal(
    (diagJson.diagnostics as { neonTouched: boolean }).neonTouched,
    false,
  );
  assert.equal(
    (diagJson.diagnostics as { readSource: string }).readSource,
    "neon",
  );
  assert.equal(
    (diagJson.diagnostics as { syncEnabled: boolean }).syncEnabled,
    false,
  );

  // POST with client-supplied credentials/SQL -> 400 rejected
  const badPostRes = await adminHandlers.POST(
    new Request("https://hikaritv.cc.cd/api/admin/turso-catalog", {
      method: "POST",
      headers: {
        host: "hikaritv.cc.cd",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        url: "libsql://evil.turso.io",
        sql: "DROP TABLE catalog_anime",
      }),
    }),
  );
  assert.equal(badPostRes.status, 400);
  assert.equal(syncCalls, 0);

  // POST valid admin in Etapa T1 (default disabled) -> 403 sync_disabled without calling runSync
  const blockedPostRes = await adminHandlers.POST(
    new Request("https://hikaritv.cc.cd/api/admin/turso-catalog", {
      method: "POST",
      headers: { host: "hikaritv.cc.cd" },
    }),
  );
  assert.equal(blockedPostRes.status, 403);
  const blockedJson = (await blockedPostRes.json()) as Record<string, unknown>;
  assert.equal(blockedJson.blocked, true);
  assert.equal(blockedJson.reason, "sync_disabled");
  assert.equal(syncCalls, 0);
});

test("8. executeTursoCatalogBatch executes atomically and sanitizeSyncError redacts DB/Redis URLs", async () => {
  const client = createMemoryTursoClient();
  await ensureTursoCatalogSchema({ clientOverride: client });

  await executeTursoCatalogBatch(
    [
      {
        sql: `INSERT INTO "catalog_anime" ("id", "title") VALUES (?, ?)`,
        args: ["batch-1", "Batch Anime"],
      },
    ],
    { clientOverride: client },
  );

  const check = await executeTursoCatalogQuery(
    `SELECT "title" FROM "catalog_anime" WHERE "id" = ?`,
    ["batch-1"],
    { clientOverride: client },
  );
  assert.equal(
    (check.rows[0] as Record<string, unknown>).title,
    "Batch Anime",
  );

  const sanitized = sanitizeSyncError(
    new Error(
      "postgres://user:pass@ep.neon.tech/db and libsql://db.turso.io token=abc123",
    ),
    {
      TURSO_CATALOG_DATABASE_URL: "libsql://db.turso.io",
      TURSO_CATALOG_AUTH_TOKEN: "abc123",
    },
  );
  assert.ok(!sanitized.includes("ep.neon.tech"));
  assert.ok(!sanitized.includes("db.turso.io"));
  assert.ok(!sanitized.includes("abc123"));
});

test("9. Isolation invariants hold for turso.ts, turso-catalog.ts, and turso-schema.server.ts", () => {
  const tursoSrc = readFileSync(
    join(process.cwd(), "src", "lib", "turso.ts"),
    "utf8",
  );
  assert.ok(!/\bDATABASE_URL\b/.test(tursoSrc));
  assert.ok(!tursoSrc.includes("@/lib/db"));
  assert.ok(!tursoSrc.includes("./db"));
  assert.ok(!/\bSUPABASE_DB_URL\b/.test(tursoSrc));
  assert.ok(!/\bTURSO_CATALOG_DATABASE_URL\b/.test(tursoSrc));
  assert.ok(!/\bTURSO_CATALOG_AUTH_TOKEN\b/.test(tursoSrc));

  const catalogTursoSrc = readFileSync(
    join(process.cwd(), "src", "lib", "turso-catalog.ts"),
    "utf8",
  );
  assert.ok(!/\bDATABASE_URL\b/.test(catalogTursoSrc));
  assert.ok(!catalogTursoSrc.includes("@/lib/db"));
  assert.ok(!catalogTursoSrc.includes("./db"));
  assert.ok(!/\bSUPABASE_DB_URL\b/.test(catalogTursoSrc));
  assert.ok(!/\bTURSO_DATABASE_URL\b/.test(catalogTursoSrc));
  assert.ok(!/\bTURSO_AUTH_TOKEN\b/.test(catalogTursoSrc));

  const schemaSrc = readFileSync(
    join(process.cwd(), "src", "lib", "turso-schema.server.ts"),
    "utf8",
  );
  assert.ok(!schemaSrc.includes("@/lib/db"));
  assert.ok(!/\bDATABASE_URL\b/.test(schemaSrc));
});

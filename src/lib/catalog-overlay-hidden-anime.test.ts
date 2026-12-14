import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { createClient } from "@libsql/client/node";
import type { Client } from "@libsql/client/web";
import { resetCacheMetricsForTests } from "@/lib/cache-metrics";
import {
  applyDbCatalogOverlayToDetail,
  buildLocalAnimeFromDb,
  invalidateCatalogIndex,
  loadCatalogIndex,
  type CatalogIndex,
} from "@/lib/catalog-server-overlay.server";
import type { Sql } from "@/lib/db";
import { invalidatePublicVisibilityCache } from "@/lib/public-visibility-server";
import { EMPTY_PUBLIC_VISIBILITY_CONTEXT } from "@/lib/public-visibility";
import {
  resetRedisClientInstancesForTests,
  type RedisEvalClient,
} from "@/lib/redis";
import {
  getTursoCatalogClient,
  resetTursoCatalogClientForTests,
} from "@/lib/turso-catalog";
import { resetTursoCatalogReadinessCacheForTests } from "@/lib/turso-catalog-config";
import { ensureTursoCatalogSchema } from "@/lib/turso-schema.server";
import type { Anime } from "@/lib/types";

const openClients: Client[] = [];

const ORIGINAL_ENV = {
  HIKARI_CATALOG_READ_SOURCE: process.env.HIKARI_CATALOG_READ_SOURCE,
  TURSO_CATALOG_DATABASE_URL: process.env.TURSO_CATALOG_DATABASE_URL,
  TURSO_CATALOG_AUTH_TOKEN: process.env.TURSO_CATALOG_AUTH_TOKEN,
  DATABASE_URL: process.env.DATABASE_URL,
  UPSTASH_REDIS_REST_URL: process.env.UPSTASH_REDIS_REST_URL,
  UPSTASH_REDIS_REST_TOKEN: process.env.UPSTASH_REDIS_REST_TOKEN,
};

const globalDbRef = globalThis as typeof globalThis & {
  __pgSqlPromise__?: Promise<Sql>;
  __pgPoolUrl__?: string;
};

const ORIGINAL_PG_PROMISE = globalDbRef.__pgSqlPromise__;
const ORIGINAL_PG_POOL_URL = globalDbRef.__pgPoolUrl__;

function restoreEnvironment(): void {
  const keys = [
    "HIKARI_CATALOG_READ_SOURCE",
    "TURSO_CATALOG_DATABASE_URL",
    "TURSO_CATALOG_AUTH_TOKEN",
    "DATABASE_URL",
    "UPSTASH_REDIS_REST_URL",
    "UPSTASH_REDIS_REST_TOKEN",
  ] as const;
  for (const key of keys) {
    const prev = ORIGINAL_ENV[key];
    if (prev === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = prev;
    }
  }
  globalDbRef.__pgSqlPromise__ = ORIGINAL_PG_PROMISE;
  globalDbRef.__pgPoolUrl__ = ORIGINAL_PG_POOL_URL;
}

function createMemoryTursoClient(): Client {
  const client = createClient({ url: ":memory:" }) as unknown as Client;
  openClients.push(client);
  return client;
}

function installMockTursoClient(client: Client): void {
  process.env.TURSO_CATALOG_DATABASE_URL = "https://unit-test-hidden.turso.io";
  process.env.TURSO_CATALOG_AUTH_TOKEN = "unit-test-hidden-token";
  const placeholder = getTursoCatalogClient();
  assert.ok(placeholder, "Expected placeholder Turso catalog singleton entry");
  const ref = globalThis as unknown as {
    __hikariTursoCatalogClientEntry__?: { fingerprint: string; client: Client };
  };
  assert.ok(ref.__hikariTursoCatalogClientEntry__);
  ref.__hikariTursoCatalogClientEntry__.client = client;
}

interface MockNeonAnimeRow {
  id: string;
  title: string;
  anilistId: number | null;
  malId: number | null;
  kitsuId: number | null;
  titleRomaji: string | null;
  titleEnglish: string | null;
  titleNative: string | null;
  cover: string | null;
  banner: string | null;
  synopsis: string | null;
  format: string | null;
  status: string | null;
  episodesCount: number | null;
  year: number | null;
  season: string | null;
  genres: string[] | null;
  trailerId: string | null;
  hidden: boolean;
  score: number | null;
  archived_at?: string | null;
  episode_history?: unknown;
  country_of_origin?: string | null;
  duplicate_of_id?: string | null;
  updatedAt?: string;
  hasEpisode?: boolean;
  hasDubbedEpisode?: boolean;
}

interface MockNeonAliasRow {
  old_id: string;
  current_id: string | null;
  anilist_id?: number | null;
  mal_id?: number | null;
  kitsu_id?: number | null;
  title_norm?: string | null;
  format?: string | null;
  year?: number | null;
  is_dubbed?: boolean;
  episode_history?: unknown;
  archived_at?: string | null;
  updated_at?: string | null;
}

let mockNeonUrlCounter = 0;

function installInMemoryNeonDb(seed: {
  animes: MockNeonAnimeRow[];
  aliases?: MockNeonAliasRow[];
}): { getCallCount: () => number; queries: string[] } {
  let calls = 0;
  const queries: string[] = [];
  const aliases = seed.aliases ?? [];
  mockNeonUrlCounter += 1;
  const mockUrl = `postgres://unit-test-hidden:unit-test-hidden@127.0.0.1:5432/unit_test_hidden_${mockNeonUrlCounter}`;
  process.env.DATABASE_URL = mockUrl;

  const toDbRow = (r: MockNeonAnimeRow) => ({
    id: r.id,
    title: r.title,
    anilistId: r.anilistId,
    malId: r.malId,
    kitsuId: r.kitsuId,
    titleRomaji: r.titleRomaji,
    titleEnglish: r.titleEnglish,
    titleNative: r.titleNative,
    cover: r.cover,
    banner: r.banner,
    synopsis: r.synopsis,
    format: r.format,
    status: r.status,
    episodesCount: r.episodesCount,
    year: r.year,
    season: r.season,
    genres: r.genres,
    trailerId: r.trailerId,
    hidden: r.hidden,
    score: r.score,
    archived_at: r.archived_at ?? null,
    episode_history: r.episode_history ?? null,
    country_of_origin: r.country_of_origin ?? "JP",
    duplicate_of_id: r.duplicate_of_id ?? null,
    countryOfOrigin: r.country_of_origin ?? "JP",
    duplicateOfId: r.duplicate_of_id ?? null,
    updatedAt: r.updatedAt ?? "2026-12-14T10:00:00.000Z",
    hasEpisode: Boolean(r.hasEpisode),
    hasDubbedEpisode: Boolean(r.hasDubbedEpisode),
  });

  const handleQuery = async (sqlText: string, params: unknown[]): Promise<unknown[]> => {
    calls += 1;
    queries.push(sqlText);
    const activeAnimes = seed.animes.filter((a) => !a.archived_at);

    if (sqlText.includes('FROM "catalog_anime_id_alias"')) {
      if (sqlText.includes('WHERE "old_id" =')) {
        const oldId = String(params[0] ?? "");
        return aliases.filter((a) => a.old_id === oldId);
      }
      if (sqlText.includes('WHERE "current_id" =')) {
        const currentId = String(params[0] ?? "");
        return aliases
          .filter((a) => a.current_id === currentId && !a.archived_at)
          .map((a) => ({ old_id: a.old_id }));
      }
      return aliases.map((a) => ({
        oldId: a.old_id,
        currentId: a.current_id,
        anilistId: a.anilist_id ?? null,
        malId: a.mal_id ?? null,
        kitsuId: a.kitsu_id ?? null,
      }));
    }

    if (sqlText.includes('FROM "catalog_anime" a') && sqlText.includes('WHERE a."id" = $1')) {
      const targetId = String(params[0] ?? "");
      return activeAnimes.filter((a) => a.id === targetId).map(toDbRow);
    }

    if (sqlText.includes('FROM "catalog_anime" a') && sqlText.includes('WHERE a."archived_at" IS NULL')) {
      return activeAnimes.map(toDbRow);
    }

    if (sqlText.includes('FROM "catalog_anime"') && sqlText.includes('WHERE "id" = $1')) {
      const targetId = String(params[0] ?? "");
      if (sqlText.includes('"archived_at" IS NOT NULL')) {
        return seed.animes.filter((a) => a.id === targetId && a.archived_at).map(toDbRow);
      }
      return activeAnimes.filter((a) => a.id === targetId).map(toDbRow);
    }

    if (
      sqlText.includes('FROM "catalog_anime"') &&
      sqlText.includes('"anilistId" =') &&
      sqlText.includes('"malId" =') &&
      sqlText.includes('"kitsuId" =')
    ) {
      const ani = typeof params[0] === "number" ? params[0] : null;
      const mal = typeof params[2] === "number" ? params[2] : null;
      const kitsu = typeof params[4] === "number" ? params[4] : null;
      return activeAnimes
        .filter(
          (a) =>
            (ani !== null && a.anilistId === ani) ||
            (mal !== null && a.malId === mal) ||
            (kitsu !== null && a.kitsuId === kitsu),
        )
        .map(toDbRow);
    }

    if (sqlText.includes('FROM "catalog_season"')) {
      return [];
    }
    if (sqlText.includes('FROM "catalog_episode"')) {
      return [];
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
    return (await handleQuery(text, values)) as T[];
  }) as unknown as Sql;

  sql.query = async <T = Record<string, unknown>>(
    text: string,
    params: unknown[] = [],
  ): Promise<T[]> => {
    return (await handleQuery(text, params)) as T[];
  };

  globalDbRef.__pgPoolUrl__ = mockUrl;
  globalDbRef.__pgSqlPromise__ = Promise.resolve(sql);
  return { getCallCount: () => calls, queries };
}

class NoopMockRedis implements RedisEvalClient {
  async del(): Promise<number> {
    return 0;
  }
  async eval<TArgs extends unknown[], TData = unknown>(
    script: string,
    keys: string[],
  ): Promise<TData> {
    if (script.includes('redis.call("GET", KEYS[1])')) {
      const out: string[] = [""];
      for (let i = 1; i < keys.length; i += 1) out.push(":1");
      return out as TData;
    }
    return ["inserted"] as TData;
  }
}

function makeRemoteAnime(overrides: Partial<Anime> = {}): Anime {
  return {
    id: "154587",
    anilistId: 154587,
    malId: 52991,
    kitsuId: 46474,
    titles: {
      romaji: "Sousou no Frieren (AniList)",
      english: "Frieren: Beyond Journey's End (AniList)",
      native: "葬送のフリーレン",
    },
    cover: "https://anilist.example/cover.jpg",
    banner: "https://anilist.example/banner.jpg",
    synopsis: "Sinopse original da AniList.",
    score: 91,
    genres: ["Adventure", "Drama", "Fantasy"],
    format: "TV",
    status: "RELEASING",
    episodesCount: 28,
    season: "FALL",
    year: 2023,
    trailerId: "anilist-trailer",
    countryOfOrigin: "JP",
    studios: ["Madhouse"],
    streamingEpisodes: [],
    seasons: [],
    recommendations: [],
    characters: [],
    staff: [],
    ...overrides,
  };
}

async function seedTursoHiddenAnime(
  client: Client,
  row: {
    id: string;
    title: string;
    anilistId?: number | null;
    malId?: number | null;
    kitsuId?: number | null;
    titleRomaji?: string | null;
    titleEnglish?: string | null;
    titleNative?: string | null;
    cover?: string | null;
    banner?: string | null;
    synopsis?: string | null;
    format?: string | null;
    status?: string | null;
    episodesCount?: number | null;
    year?: number | null;
    season?: string | null;
    genres?: string[];
    trailerId?: string | null;
    hidden?: number;
    score?: number | null;
    duplicateOfId?: string | null;
    hasEpisode?: boolean;
  },
): Promise<void> {
  await client.execute({
    sql: `INSERT INTO "catalog_anime" (
      "id", "title", "anilistId", "malId", "kitsuId",
      "titleRomaji", "titleEnglish", "titleNative",
      "cover", "banner", "synopsis", "format", "status",
      "episodesCount", "year", "season", "genres", "trailerId",
      "title_norm", "search_blob", "hidden", "score",
      "country_of_origin", "duplicate_of_id", "createdAt", "updatedAt"
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'JP', ?, '2026-12-14T09:00:00.000Z', '2026-12-14T10:00:00.000Z')`,
    args: [
      row.id,
      row.title,
      row.anilistId ?? null,
      row.malId ?? null,
      row.kitsuId ?? null,
      row.titleRomaji ?? null,
      row.titleEnglish ?? null,
      row.titleNative ?? null,
      row.cover ?? null,
      row.banner ?? null,
      row.synopsis ?? null,
      row.format ?? null,
      row.status ?? null,
      row.episodesCount ?? null,
      row.year ?? null,
      row.season ?? null,
      JSON.stringify(row.genres ?? []),
      row.trailerId ?? null,
      row.title.toLowerCase(),
      row.title.toLowerCase(),
      row.hidden ?? 1,
      row.score ?? null,
      row.duplicateOfId ?? null,
    ],
  });

  if (row.hasEpisode) {
    await client.execute({
      sql: `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "videoUrl", "audio", "published")
            VALUES (?, ?, 1, 1, 'Episódio 1', 'https://cdn.example/ep1.m3u8', 'sub', 1)`,
      args: [`ep-${row.id}-1`, row.id],
    });
  }
}

beforeEach(() => {
  restoreEnvironment();
  resetTursoCatalogClientForTests();
  resetTursoCatalogReadinessCacheForTests();
  resetRedisClientInstancesForTests();
  resetCacheMetricsForTests();
  invalidateCatalogIndex();
  invalidatePublicVisibilityCache();
});

afterEach(async () => {
  invalidateCatalogIndex();
  invalidatePublicVisibilityCache();
  resetTursoCatalogClientForTests();
  resetTursoCatalogReadinessCacheForTests();
  resetRedisClientInstancesForTests();
  resetCacheMetricsForTests();
  while (openClients.length > 0) {
    const c = openClients.pop();
    try {
      c?.close();
    } catch {
      // ignore close errors
    }
  }
  restoreEnvironment();
});

test("1. Anime oculto por AniList ID aplica metadados canônicos do banco (FINISHED sobre RELEASING) em Neon e Turso sem alterar CatalogIndex", async () => {
  const redis = new NoopMockRedis();

  // --- Neon ---
  process.env.HIKARI_CATALOG_READ_SOURCE = "neon";
  installInMemoryNeonDb({
    animes: [
      {
        id: "154587",
        title: "Frieren Canônico DB",
        anilistId: 154587,
        malId: 52991,
        kitsuId: 46474,
        titleRomaji: "Sousou no Frieren DB",
        titleEnglish: "Frieren DB EN",
        titleNative: "葬送のフリーレン DB",
        cover: "https://cdn.hikari.test/frieren-cover.jpg?hv=2",
        banner: "https://cdn.hikari.test/frieren-banner.jpg?hv=2",
        synopsis: "Sinopse administrativa persistida no banco.",
        format: "OVA",
        status: "FINISHED",
        episodesCount: 28,
        year: 2024,
        season: "WINTER",
        genres: ["Adventure", "Fantasy"],
        trailerId: "db-trailer-99",
        hidden: true,
        score: 96,
        hasEpisode: true,
      },
    ],
  });

  const publicIndex = await loadCatalogIndex({ redisOverride: redis });
  assert.equal(publicIndex?.byId.has("154587") ?? false, false, "CatalogIndex público deve continuar ignorando hidden = true");

  const neonOverlay = await applyDbCatalogOverlayToDetail(
    makeRemoteAnime(),
    "154587",
    { includeBlocked: true, redisOverride: redis },
  );
  assert.ok(neonOverlay);
  assert.equal(neonOverlay.status, "FINISHED");
  assert.equal(neonOverlay.titles.romaji, "Sousou no Frieren DB");
  assert.equal(neonOverlay.titles.english, "Frieren DB EN");
  assert.equal(neonOverlay.titles.native, "葬送のフリーレン DB");
  assert.equal(neonOverlay.format, "OVA");
  assert.equal(neonOverlay.synopsis, "Sinopse administrativa persistida no banco.");
  assert.equal(neonOverlay.season, "WINTER");
  assert.equal(neonOverlay.year, 2024);
  assert.deepEqual(neonOverlay.genres, ["Adventure", "Fantasy"]);
  assert.equal(neonOverlay.cover, "https://cdn.hikari.test/frieren-cover.jpg");
  assert.equal(neonOverlay.banner, "https://cdn.hikari.test/frieren-banner.jpg");
  assert.equal(neonOverlay.trailerId, "db-trailer-99");
  assert.equal(neonOverlay.score, 96);
  assert.equal(neonOverlay.hasEpisode, true);
  assert.equal(neonOverlay.hidden, true);
  assert.equal(neonOverlay.serverCatalogId, "154587");

  // --- Turso ---
  invalidateCatalogIndex();
  process.env.HIKARI_CATALOG_READ_SOURCE = "turso";
  const client = createMemoryTursoClient();
  await ensureTursoCatalogSchema({ clientOverride: client });
  installMockTursoClient(client);

  await seedTursoHiddenAnime(client, {
    id: "local-hidden-frieren",
    title: "Frieren Turso DB",
    anilistId: 154587,
    malId: 52991,
    kitsuId: 46474,
    titleRomaji: "Sousou no Frieren Turso",
    titleEnglish: "Frieren Turso EN",
    titleNative: "葬送のフリーレン Turso",
    cover: "https://cdn.hikari.test/turso-cover.jpg",
    banner: "https://cdn.hikari.test/turso-banner.jpg",
    synopsis: "Sinopse Turso.",
    format: "SPECIAL",
    status: "FINISHED",
    episodesCount: 16,
    year: 2025,
    season: "SPRING",
    genres: ["Drama", "Magic"],
    trailerId: "turso-trailer",
    hidden: 1,
    score: 95,
    hasEpisode: true,
  });

  const tursoOverlay = await applyDbCatalogOverlayToDetail(
    makeRemoteAnime(),
    "154587",
    { includeBlocked: true, redisOverride: redis },
  );
  assert.ok(tursoOverlay);
  assert.equal(tursoOverlay.serverCatalogId, "local-hidden-frieren");
  assert.equal(tursoOverlay.status, "FINISHED");
  assert.equal(tursoOverlay.titles.romaji, "Sousou no Frieren Turso");
  assert.equal(tursoOverlay.format, "SPECIAL");
  assert.equal(tursoOverlay.synopsis, "Sinopse Turso.");
  assert.equal(tursoOverlay.season, "SPRING");
  assert.equal(tursoOverlay.year, 2025);
  assert.deepEqual(tursoOverlay.genres, ["Drama", "Magic"]);
  assert.equal(tursoOverlay.cover, "https://cdn.hikari.test/turso-cover.jpg");
  assert.equal(tursoOverlay.banner, "https://cdn.hikari.test/turso-banner.jpg");
  assert.equal(tursoOverlay.hasEpisode, true);
  assert.equal(tursoOverlay.hidden, true);
});

test("2. Anime oculto por MAL ID (mal-*) recebe metadados canônicos do banco em Neon e Turso", async () => {
  const redis = new NoopMockRedis();

  process.env.HIKARI_CATALOG_READ_SOURCE = "neon";
  installInMemoryNeonDb({
    animes: [
      {
        id: "local-mal-hidden",
        title: "Anime MAL Oculto",
        anilistId: null,
        malId: 52991,
        kitsuId: null,
        titleRomaji: "MAL Hidden Romaji",
        titleEnglish: "MAL Hidden EN",
        titleNative: null,
        cover: "https://cdn.hikari.test/mal-cover.jpg",
        banner: null,
        synopsis: "Sinopse MAL DB",
        format: "MOVIE",
        status: "FINISHED",
        episodesCount: 1,
        year: 2024,
        season: "SUMMER",
        genres: ["Action"],
        trailerId: null,
        hidden: true,
        score: 89,
      },
    ],
  });

  const neonMal = await applyDbCatalogOverlayToDetail(
    makeRemoteAnime({ id: "mal-52991", anilistId: undefined, malId: 52991, kitsuId: undefined, status: "RELEASING" }),
    "mal-52991",
    { includeBlocked: true, redisOverride: redis },
  );
  assert.ok(neonMal);
  assert.equal(neonMal.serverCatalogId, "local-mal-hidden");
  assert.equal(neonMal.status, "FINISHED");
  assert.equal(neonMal.titles.romaji, "MAL Hidden Romaji");
  assert.equal(neonMal.format, "MOVIE");
  assert.equal(neonMal.hidden, true);

  const neonLocalMal = await buildLocalAnimeFromDb("mal-52991", {
    includeBlocked: true,
    redisOverride: redis,
  });
  assert.ok(neonLocalMal);
  assert.equal(neonLocalMal.id, "local-mal-hidden");
  assert.equal(neonLocalMal.status, "FINISHED");
  assert.equal(neonLocalMal.hidden, true);

  invalidateCatalogIndex();
  process.env.HIKARI_CATALOG_READ_SOURCE = "turso";
  const client = createMemoryTursoClient();
  await ensureTursoCatalogSchema({ clientOverride: client });
  installMockTursoClient(client);
  await seedTursoHiddenAnime(client, {
    id: "local-mal-hidden-turso",
    title: "Anime MAL Turso",
    malId: 52991,
    titleRomaji: "MAL Turso Romaji",
    format: "OVA",
    status: "FINISHED",
    hidden: 1,
  });

  const tursoMal = await applyDbCatalogOverlayToDetail(
    makeRemoteAnime({ id: "mal-52991", anilistId: undefined, malId: 52991, kitsuId: undefined, status: "RELEASING" }),
    "mal-52991",
    { includeBlocked: true, redisOverride: redis },
  );
  assert.ok(tursoMal);
  assert.equal(tursoMal.serverCatalogId, "local-mal-hidden-turso");
  assert.equal(tursoMal.status, "FINISHED");
  assert.equal(tursoMal.titles.romaji, "MAL Turso Romaji");
  assert.equal(tursoMal.format, "OVA");
  assert.equal(tursoMal.hidden, true);
});

test("3. Anime oculto por Kitsu ID (kitsu-*) recebe metadados canônicos do banco em Neon e Turso", async () => {
  const redis = new NoopMockRedis();

  process.env.HIKARI_CATALOG_READ_SOURCE = "neon";
  installInMemoryNeonDb({
    animes: [
      {
        id: "local-kitsu-hidden",
        title: "Anime Kitsu Oculto",
        anilistId: null,
        malId: null,
        kitsuId: 46474,
        titleRomaji: "Kitsu Hidden Romaji",
        titleEnglish: null,
        titleNative: null,
        cover: null,
        banner: null,
        synopsis: "Sinopse Kitsu DB",
        format: "ONA",
        status: "FINISHED",
        episodesCount: 12,
        year: 2022,
        season: "SPRING",
        genres: ["Sci-Fi"],
        trailerId: null,
        hidden: true,
        score: 84,
      },
    ],
  });

  const neonKitsu = await applyDbCatalogOverlayToDetail(
    makeRemoteAnime({ id: "kitsu-46474", anilistId: undefined, malId: undefined, kitsuId: 46474, status: "RELEASING" }),
    "kitsu-46474",
    { includeBlocked: true, redisOverride: redis },
  );
  assert.ok(neonKitsu);
  assert.equal(neonKitsu.serverCatalogId, "local-kitsu-hidden");
  assert.equal(neonKitsu.status, "FINISHED");
  assert.equal(neonKitsu.titles.romaji, "Kitsu Hidden Romaji");
  assert.equal(neonKitsu.format, "ONA");
  assert.equal(neonKitsu.hidden, true);

  invalidateCatalogIndex();
  process.env.HIKARI_CATALOG_READ_SOURCE = "turso";
  const client = createMemoryTursoClient();
  await ensureTursoCatalogSchema({ clientOverride: client });
  installMockTursoClient(client);
  await seedTursoHiddenAnime(client, {
    id: "local-kitsu-hidden-turso",
    title: "Anime Kitsu Turso",
    kitsuId: 46474,
    titleRomaji: "Kitsu Turso Romaji",
    status: "FINISHED",
    hidden: 1,
  });

  const tursoKitsu = await applyDbCatalogOverlayToDetail(
    makeRemoteAnime({ id: "kitsu-46474", anilistId: undefined, malId: undefined, kitsuId: 46474, status: "RELEASING" }),
    "kitsu-46474",
    { includeBlocked: true, redisOverride: redis },
  );
  assert.ok(tursoKitsu);
  assert.equal(tursoKitsu.serverCatalogId, "local-kitsu-hidden-turso");
  assert.equal(tursoKitsu.status, "FINISHED");
  assert.equal(tursoKitsu.titles.romaji, "Kitsu Turso Romaji");
  assert.equal(tursoKitsu.hidden, true);
});

test("4. Anime visível (hidden = false) preserva o comportamento atual de overlay", async () => {
  const redis = new NoopMockRedis();
  process.env.HIKARI_CATALOG_READ_SOURCE = "neon";
  installInMemoryNeonDb({
    animes: [
      {
        id: "154587",
        title: "Frieren Visível",
        anilistId: 154587,
        malId: 52991,
        kitsuId: 46474,
        titleRomaji: "Frieren Visível DB",
        titleEnglish: null,
        titleNative: null,
        cover: "https://cdn.hikari.test/vis-cover.jpg",
        banner: null,
        synopsis: "Sinopse visível",
        format: "TV",
        status: "FINISHED",
        episodesCount: 28,
        year: 2023,
        season: "FALL",
        genres: ["Adventure"],
        trailerId: null,
        hidden: false,
        score: 92,
        hasEpisode: true,
      },
    ],
  });

  const publicRes = await applyDbCatalogOverlayToDetail(makeRemoteAnime(), "154587", {
    includeBlocked: false,
    visCtx: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
    redisOverride: redis,
  });
  assert.ok(publicRes);
  assert.equal(publicRes.status, "FINISHED");
  assert.equal(publicRes.titles.romaji, "Frieren Visível DB");
  assert.equal(publicRes.hasEpisode, true);

  const adminRes = await applyDbCatalogOverlayToDetail(makeRemoteAnime(), "154587", {
    includeBlocked: true,
    redisOverride: redis,
  });
  assert.ok(adminRes);
  assert.equal(adminRes.status, "FINISHED");
  assert.equal(adminRes.hidden, false);
});

test("5. Com includeBlocked: false, anime oculto e seus metadados NÃO são expostos em detalhes públicos (Neon e Turso)", async () => {
  const redis = new NoopMockRedis();

  // Neon
  process.env.HIKARI_CATALOG_READ_SOURCE = "neon";
  installInMemoryNeonDb({
    animes: [
      {
        id: "154587",
        title: "Secreto DB",
        anilistId: 154587,
        malId: 52991,
        kitsuId: 46474,
        titleRomaji: "Titulo Oculto Privado",
        titleEnglish: "Hidden Secret",
        titleNative: null,
        cover: "https://cdn.hikari.test/hidden-secret-cover.jpg",
        banner: "https://cdn.hikari.test/hidden-secret-banner.jpg",
        synopsis: "Sinopse privada oculta.",
        format: "SPECIAL",
        status: "FINISHED",
        episodesCount: 1,
        year: 2025,
        season: "SUMMER",
        genres: ["Mystery"],
        trailerId: null,
        hidden: true,
        score: 99,
        hasEpisode: true,
      },
    ],
  });

  const publicDetailNeon = await applyDbCatalogOverlayToDetail(
    makeRemoteAnime(),
    "154587",
    {
      includeBlocked: false,
      visCtx: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
      redisOverride: redis,
    },
  );
  assert.ok(publicDetailNeon);
  assert.equal(publicDetailNeon.status, "RELEASING", "Não deve aplicar status do banco oculto ao público");
  assert.equal(publicDetailNeon.titles.romaji, "Sousou no Frieren (AniList)");
  assert.equal(publicDetailNeon.cover, "https://anilist.example/cover.jpg");
  assert.equal(publicDetailNeon.hasEpisode, false);
  assert.equal(publicDetailNeon.isDubbed, false);
  assert.equal(publicDetailNeon.serverCatalogId, undefined);

  // Mesmo se um catalogIndex customizado contiver a linha hidden, includeBlocked: false não deve expor
  const poisonedIndex: CatalogIndex = {
    byId: new Map([
      [
        "154587",
        {
          id: "154587",
          title: "Poisoned",
          anilistId: 154587,
          malId: 52991,
          kitsuId: 46474,
          titleRomaji: "Vazamento Proibido",
          titleEnglish: null,
          titleNative: null,
          cover: "https://cdn.hikari.test/leak.jpg",
          banner: null,
          synopsis: "Vazamento",
          format: "OVA",
          status: "FINISHED",
          episodesCount: 1,
          year: 2025,
          season: "SPRING",
          genres: [],
          trailerId: null,
          hidden: true,
          score: 100,
          updatedAt: null,
          hasEpisode: true,
        },
      ],
    ]),
    byAnilistId: new Map(),
    byMalId: new Map(),
    byKitsuId: new Map(),
  };
  const guardedDetail = await applyDbCatalogOverlayToDetail(
    makeRemoteAnime(),
    "154587",
    {
      includeBlocked: false,
      visCtx: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
      catalogIndex: poisonedIndex,
      redisOverride: redis,
    },
  );
  assert.ok(guardedDetail);
  assert.equal(guardedDetail.status, "RELEASING");
  assert.equal(guardedDetail.titles.romaji, "Sousou no Frieren (AniList)");
  assert.equal(guardedDetail.hasEpisode, false);

  // Sem detalhe remoto (anime local oculto): buildLocalAnimeFromDb com includeBlocked: false retorna null
  const publicLocalNeon = await buildLocalAnimeFromDb("154587", {
    includeBlocked: false,
    visCtx: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
    redisOverride: redis,
  });
  assert.equal(publicLocalNeon, null);

  // Turso
  invalidateCatalogIndex();
  process.env.HIKARI_CATALOG_READ_SOURCE = "turso";
  const client = createMemoryTursoClient();
  await ensureTursoCatalogSchema({ clientOverride: client });
  installMockTursoClient(client);
  await seedTursoHiddenAnime(client, {
    id: "154587",
    title: "Turso Oculto Público",
    anilistId: 154587,
    titleRomaji: "Turso Oculto Privado",
    status: "FINISHED",
    hidden: 1,
    hasEpisode: true,
  });

  const publicDetailTurso = await applyDbCatalogOverlayToDetail(
    makeRemoteAnime(),
    "154587",
    {
      includeBlocked: false,
      visCtx: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
      redisOverride: redis,
    },
  );
  assert.ok(publicDetailTurso);
  assert.equal(publicDetailTurso.status, "RELEASING");
  assert.equal(publicDetailTurso.titles.romaji, "Sousou no Frieren (AniList)");
  assert.equal(publicDetailTurso.hasEpisode, false);

  const publicLocalTurso = await buildLocalAnimeFromDb("154587", {
    includeBlocked: false,
    visCtx: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
    redisOverride: redis,
  });
  assert.equal(publicLocalTurso, null);
});

test("6. Anime externo sem correspondência no banco preserva fallback original sem erro", async () => {
  const redis = new NoopMockRedis();
  process.env.HIKARI_CATALOG_READ_SOURCE = "neon";
  installInMemoryNeonDb({ animes: [] });

  const remote = makeRemoteAnime({ id: "998877", anilistId: 998877, malId: 887766, kitsuId: undefined });
  const overlaid = await applyDbCatalogOverlayToDetail(remote, "998877", {
    includeBlocked: true,
    redisOverride: redis,
  });
  assert.ok(overlaid);
  assert.equal(overlaid.id, "998877");
  assert.equal(overlaid.status, "RELEASING");
  assert.equal(overlaid.titles.romaji, "Sousou no Frieren (AniList)");
  assert.equal(overlaid.hasEpisode, false);
  assert.equal(overlaid.isDubbed, false);
});

test("7. Alias histórico e ID externo resolvem o anime canônico exato sem selecionar outro anime nem cruzar dublado vs legendado", async () => {
  const redis = new NoopMockRedis();

  // Neon: alias histórico -> canônico oculto, além de versão dublada oculta e outro anime com MAL diferente
  process.env.HIKARI_CATALOG_READ_SOURCE = "neon";
  installInMemoryNeonDb({
    animes: [
      {
        id: "local-dub-154587",
        title: "Sousou no Frieren (Dublado)",
        anilistId: 154587,
        malId: 52991,
        kitsuId: null,
        titleRomaji: "Sousou no Frieren (Dublado)",
        titleEnglish: null,
        titleNative: null,
        cover: "https://cdn.hikari.test/dub-cover.jpg",
        banner: null,
        synopsis: "Sinopse DUBLADO",
        format: "TV",
        status: "CANCELLED",
        episodesCount: 28,
        year: 2023,
        season: "FALL",
        genres: [],
        trailerId: null,
        hidden: true,
        score: 80,
        duplicate_of_id: "canon-sub-154587",
      },
      {
        id: "canon-sub-154587",
        title: "Sousou no Frieren Legendado Canônico",
        anilistId: 154587,
        malId: 52991,
        kitsuId: 46474,
        titleRomaji: "Frieren Sub Canônico",
        titleEnglish: null,
        titleNative: null,
        cover: "https://cdn.hikari.test/sub-cover.jpg",
        banner: null,
        synopsis: "Sinopse SUB",
        format: "TV",
        status: "FINISHED",
        episodesCount: 28,
        year: 2023,
        season: "FALL",
        genres: ["Adventure"],
        trailerId: null,
        hidden: true,
        score: 94,
      },
      {
        id: "other-anime-999",
        title: "Outro Anime",
        anilistId: 999000,
        malId: 77777,
        kitsuId: null,
        titleRomaji: "Outro Anime",
        titleEnglish: null,
        titleNative: null,
        cover: null,
        banner: null,
        synopsis: "Outro anime diferente",
        format: "TV",
        status: "HIATUS",
        episodesCount: 12,
        year: 2021,
        season: "WINTER",
        genres: [],
        trailerId: null,
        hidden: true,
        score: 70,
      },
    ],
    aliases: [
      {
        old_id: "alias-frieren-old",
        current_id: "canon-sub-154587",
        anilist_id: 154587,
        mal_id: 52991,
        kitsu_id: 46474,
        is_dubbed: false,
      },
    ],
  });

  // (a) Alias histórico resolve o canônico exato (sub, FINISHED)
  const byAlias = await applyDbCatalogOverlayToDetail(
    makeRemoteAnime(),
    "alias-frieren-old",
    { includeBlocked: true, redisOverride: redis },
  );
  assert.ok(byAlias);
  assert.equal(byAlias.serverCatalogId, "canon-sub-154587");
  assert.equal(byAlias.status, "FINISHED");
  assert.equal(byAlias.titles.romaji, "Frieren Sub Canônico");
  assert.equal(byAlias.resolvedFromAliasId, "alias-frieren-old");
  assert.ok(byAlias.resolvedAliasIds?.includes("alias-frieren-old"));

  // (b) AniList ID não cruza com a versão dublada quando ambas estão no banco
  const byAniSub = await applyDbCatalogOverlayToDetail(
    makeRemoteAnime(),
    "154587",
    { includeBlocked: true, redisOverride: redis },
  );
  assert.ok(byAniSub);
  assert.equal(byAniSub.serverCatalogId, "canon-sub-154587");
  assert.equal(byAniSub.status, "FINISHED");

  // (c) Quando existe APENAS versão dublada no banco e o detalhe remoto é legendado, NÃO cruza versões incompatíveis
  installInMemoryNeonDb({
    animes: [
      {
        id: "local-only-dub-154587",
        title: "Sousou no Frieren (Dublado)",
        anilistId: 154587,
        malId: 52991,
        kitsuId: null,
        titleRomaji: "Sousou no Frieren (Dublado)",
        titleEnglish: null,
        titleNative: null,
        cover: null,
        banner: null,
        synopsis: "Dublado",
        format: "TV",
        status: "FINISHED",
        episodesCount: 28,
        year: 2023,
        season: "FALL",
        genres: [],
        trailerId: null,
        hidden: true,
        score: 80,
      },
    ],
  });
  const subOpeningWithOnlyDubInDb = await applyDbCatalogOverlayToDetail(
    makeRemoteAnime({ status: "RELEASING", isDubbed: false }),
    "154587",
    { includeBlocked: true, redisOverride: redis },
  );
  assert.ok(subOpeningWithOnlyDubInDb);
  assert.equal(
    subOpeningWithOnlyDubInDb.serverCatalogId,
    undefined,
    "Detalhe legendado não deve receber overlay da versão dublada",
  );
  assert.equal(subOpeningWithOnlyDubInDb.status, "RELEASING");

  // (d) Abertura direta pelo ID canônico da versão dublada funciona normalmente
  const directDub = await applyDbCatalogOverlayToDetail(
    makeRemoteAnime({
      id: "local-only-dub-154587",
      titles: {
        romaji: "Sousou no Frieren (Dublado)",
        english: "",
        native: "",
      },
      isDubbed: true,
      status: "RELEASING",
    }),
    "local-only-dub-154587",
    { includeBlocked: true, redisOverride: redis },
  );
  assert.ok(directDub);
  assert.equal(directDub.serverCatalogId, "local-only-dub-154587");
  assert.equal(directDub.status, "FINISHED");

  // (e) Conflito de IDs externos: detalhe AniList 154587 com malId 77777 não seleciona other-anime-999 (anilistId 999000)
  installInMemoryNeonDb({
    animes: [
      {
        id: "other-anime-999",
        title: "Outro Anime",
        anilistId: 999000,
        malId: 77777,
        kitsuId: null,
        titleRomaji: "Outro Anime",
        titleEnglish: null,
        titleNative: null,
        cover: null,
        banner: null,
        synopsis: null,
        format: "TV",
        status: "HIATUS",
        episodesCount: 12,
        year: 2021,
        season: "WINTER",
        genres: [],
        trailerId: null,
        hidden: true,
        score: null,
      },
    ],
  });
  const nonConflicting = await applyDbCatalogOverlayToDetail(
    makeRemoteAnime({ id: "154587", anilistId: 154587, malId: 77777, status: "RELEASING" }),
    "154587",
    { includeBlocked: true, redisOverride: redis },
  );
  assert.ok(nonConflicting);
  assert.equal(nonConflicting.serverCatalogId, undefined);
  assert.equal(nonConflicting.status, "RELEASING");

  // (f) Turso: alias histórico aponta para anime oculto canônico sem cruzar versão dublada
  invalidateCatalogIndex();
  process.env.HIKARI_CATALOG_READ_SOURCE = "turso";
  const client = createMemoryTursoClient();
  await ensureTursoCatalogSchema({ clientOverride: client });
  installMockTursoClient(client);
  await seedTursoHiddenAnime(client, {
    id: "turso-canon-sub-154587",
    title: "Frieren Turso Canônico",
    anilistId: 154587,
    malId: 52991,
    kitsuId: 46474,
    titleRomaji: "Frieren Turso Sub Canônico",
    status: "FINISHED",
    hidden: 1,
  });
  await seedTursoHiddenAnime(client, {
    id: "turso-dub-154587",
    title: "Frieren Turso (Dublado)",
    anilistId: null,
    malId: null,
    titleRomaji: "Frieren Turso (Dublado)",
    status: "CANCELLED",
    duplicateOfId: "turso-canon-sub-154587",
    hidden: 1,
  });
  await client.execute({
    sql: `INSERT INTO "catalog_anime_id_alias" ("old_id", "current_id", "anilist_id", "mal_id", "kitsu_id", "is_dubbed")
          VALUES (?, ?, 154587, 52991, 46474, 0)`,
    args: ["turso-alias-old-154587", "turso-canon-sub-154587"],
  });

  const tursoByAlias = await applyDbCatalogOverlayToDetail(
    makeRemoteAnime(),
    "turso-alias-old-154587",
    { includeBlocked: true, redisOverride: redis },
  );
  assert.ok(tursoByAlias);
  assert.equal(tursoByAlias.serverCatalogId, "turso-canon-sub-154587");
  assert.equal(tursoByAlias.status, "FINISHED");
  assert.equal(tursoByAlias.titles.romaji, "Frieren Turso Sub Canônico");
  assert.equal(tursoByAlias.resolvedFromAliasId, "turso-alias-old-154587");
  assert.ok(tursoByAlias.resolvedAliasIds?.includes("turso-alias-old-154587"));

  // (g) Turso: se houver apenas versão dublada oculta com anilistId, detalhe legendado não cruza
  const dubOnlyClient = createMemoryTursoClient();
  await ensureTursoCatalogSchema({ clientOverride: dubOnlyClient });
  installMockTursoClient(dubOnlyClient);
  await seedTursoHiddenAnime(dubOnlyClient, {
    id: "turso-only-dub-154587",
    title: "Frieren Turso (Dublado)",
    anilistId: 154587,
    titleRomaji: "Frieren Turso (Dublado)",
    status: "CANCELLED",
    hidden: 1,
  });
  const tursoSubWithOnlyDub = await applyDbCatalogOverlayToDetail(
    makeRemoteAnime({ status: "RELEASING", isDubbed: false }),
    "154587",
    { includeBlocked: true, redisOverride: redis },
  );
  assert.ok(tursoSubWithOnlyDub);
  assert.equal(tursoSubWithOnlyDub.serverCatalogId, undefined);
  assert.equal(tursoSubWithOnlyDub.status, "RELEASING");
});

test("8. Isolamento estrito entre fontes: Turso ativo não lê de Neon; Neon ativo não lê de Turso", async () => {
  const redis = new NoopMockRedis();

  const neonTracker = installInMemoryNeonDb({
    animes: [
      {
        id: "154587",
        title: "Anime Neon",
        anilistId: 154587,
        malId: 52991,
        kitsuId: 46474,
        titleRomaji: "Versão Neon",
        titleEnglish: null,
        titleNative: null,
        cover: null,
        banner: null,
        synopsis: null,
        format: "TV",
        status: "CANCELLED",
        episodesCount: null,
        year: null,
        season: null,
        genres: [],
        trailerId: null,
        hidden: true,
        score: null,
      },
    ],
  });

  const client = createMemoryTursoClient();
  await ensureTursoCatalogSchema({ clientOverride: client });
  let tursoExecCalls = 0;
  const proxiedTurso = {
    protocol: client.protocol,
    closed: false,
    close: () => client.close(),
    execute: (...args: Parameters<Client["execute"]>) => {
      tursoExecCalls += 1;
      return client.execute(...args);
    },
    batch: (...args: Parameters<Client["batch"]>) => {
      tursoExecCalls += 1;
      return client.batch(...args);
    },
  } as unknown as Client;
  installMockTursoClient(proxiedTurso);
  await seedTursoHiddenAnime(client, {
    id: "154587",
    title: "Anime Turso",
    anilistId: 154587,
    malId: 52991,
    kitsuId: 46474,
    titleRomaji: "Versão Turso",
    status: "FINISHED",
    hidden: 1,
  });

  // 8a. Com Turso ativo, ZERO chamadas ao Neon
  tursoExecCalls = 0;
  const neonBeforeTurso = neonTracker.getCallCount();
  process.env.HIKARI_CATALOG_READ_SOURCE = "turso";
  invalidateCatalogIndex();
  const tursoRes = await applyDbCatalogOverlayToDetail(makeRemoteAnime(), "154587", {
    includeBlocked: true,
    redisOverride: redis,
  });
  assert.ok(tursoRes);
  assert.equal(tursoRes.titles.romaji, "Versão Turso");
  assert.equal(tursoRes.status, "FINISHED");
  assert.equal(
    neonTracker.getCallCount(),
    neonBeforeTurso,
    "Com Turso ativo, Neon não deve ser consultado",
  );
  assert.ok(tursoExecCalls > 0);

  // 8b. Com Neon ativo, ZERO chamadas ao Turso
  const tursoCallsBeforeNeon = tursoExecCalls;
  process.env.HIKARI_CATALOG_READ_SOURCE = "neon";
  invalidateCatalogIndex();
  const neonRes = await applyDbCatalogOverlayToDetail(makeRemoteAnime(), "154587", {
    includeBlocked: true,
    redisOverride: redis,
  });
  assert.ok(neonRes);
  assert.equal(neonRes.titles.romaji, "Versão Neon");
  assert.equal(neonRes.status, "CANCELLED");
  assert.equal(
    tursoExecCalls,
    tursoCallsBeforeNeon,
    "Com Neon ativo, Turso não deve ser consultado",
  );
});

test("9. Metadados ausentes (null/vazios) no banco oculto preservam fallbacks legítimos sem corromper dados (Neon e Turso)", async () => {
  const redis = new NoopMockRedis();

  // Neon com campos nulos/vazios exceto status = FINISHED
  process.env.HIKARI_CATALOG_READ_SOURCE = "neon";
  installInMemoryNeonDb({
    animes: [
      {
        id: "154587",
        title: "154587", // stub title -> não deve sobrescrever AniList romaji!
        anilistId: 154587,
        malId: 52991,
        kitsuId: 46474,
        titleRomaji: "",
        titleEnglish: null,
        titleNative: "",
        cover: "",
        banner: null,
        synopsis: "",
        format: null,
        status: "FINISHED",
        episodesCount: null,
        year: null,
        season: "",
        genres: [],
        trailerId: null,
        hidden: true,
        score: null,
      },
    ],
  });

  const neonSparse = await applyDbCatalogOverlayToDetail(
    makeRemoteAnime(),
    "154587",
    { includeBlocked: true, redisOverride: redis },
  );
  assert.ok(neonSparse);
  assert.equal(neonSparse.status, "FINISHED", "Status do banco deve prevalecer");
  assert.equal(neonSparse.titles.romaji, "Sousou no Frieren (AniList)");
  assert.equal(neonSparse.titles.english, "Frieren: Beyond Journey's End (AniList)");
  assert.equal(neonSparse.titles.native, "葬送のフリーレン");
  assert.equal(neonSparse.cover, "https://anilist.example/cover.jpg");
  assert.equal(neonSparse.banner, "https://anilist.example/banner.jpg");
  assert.equal(neonSparse.synopsis, "Sinopse original da AniList.");
  assert.equal(neonSparse.format, "TV");
  assert.equal(neonSparse.season, "FALL");
  assert.equal(neonSparse.year, 2023);
  assert.deepEqual(neonSparse.genres, ["Adventure", "Drama", "Fantasy"]);
  assert.equal(neonSparse.episodesCount, 28);
  assert.equal(neonSparse.score, 91);
  assert.equal(neonSparse.trailerId, "anilist-trailer");

  // Turso com campos nulos/vazios exceto status = FINISHED (não deve forçar "TV" nem "Anime"!)
  invalidateCatalogIndex();
  process.env.HIKARI_CATALOG_READ_SOURCE = "turso";
  const client = createMemoryTursoClient();
  await ensureTursoCatalogSchema({ clientOverride: client });
  installMockTursoClient(client);
  await seedTursoHiddenAnime(client, {
    id: "154587",
    title: "154587",
    anilistId: 154587,
    malId: 52991,
    kitsuId: 46474,
    titleRomaji: null,
    titleEnglish: "",
    titleNative: null,
    cover: null,
    banner: "",
    synopsis: null,
    format: null, // AniList tem "OVA" — não deve virar "TV"!
    status: "FINISHED",
    episodesCount: null,
    year: null,
    season: null,
    genres: [],
    trailerId: null,
    hidden: 1,
    score: null,
  });

  const tursoSparse = await applyDbCatalogOverlayToDetail(
    makeRemoteAnime({ format: "OVA" }),
    "154587",
    { includeBlocked: true, redisOverride: redis },
  );
  assert.ok(tursoSparse);
  assert.equal(tursoSparse.status, "FINISHED");
  assert.equal(tursoSparse.format, "OVA", "Campo format null no Turso não deve forçar 'TV'");
  assert.equal(tursoSparse.titles.romaji, "Sousou no Frieren (AniList)", "Stub title no Turso não deve virar 'Anime'");
  assert.equal(tursoSparse.cover, "https://anilist.example/cover.jpg");
  assert.equal(tursoSparse.banner, "https://anilist.example/banner.jpg");
  assert.equal(tursoSparse.synopsis, "Sinopse original da AniList.");
  assert.equal(tursoSparse.season, "FALL");
  assert.equal(tursoSparse.year, 2023);
  assert.deepEqual(tursoSparse.genres, ["Adventure", "Drama", "Fantasy"]);
  assert.equal(tursoSparse.episodesCount, 28);
  assert.equal(tursoSparse.score, 91);
  assert.equal(tursoSparse.trailerId, "anilist-trailer");
});

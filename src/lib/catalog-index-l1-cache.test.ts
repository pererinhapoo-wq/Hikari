import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { createClient } from "@libsql/client/node";
import type { Client } from "@libsql/client/web";
import {
  getCacheMetricsSnapshot,
  resetCacheMetricsForTests,
} from "@/lib/cache-metrics";
import {
  invalidateCatalogIndex,
  loadCatalogIndex,
  type DbCatalogAnimeRow,
} from "@/lib/catalog-server-overlay.server";
import type { Sql } from "@/lib/db";
import {
  catalogIndexRedisCooldownState,
  invalidateRedisCatalogIndex,
  resetRedisClientInstancesForTests,
  setRedisCatalogIndexWithFence,
  visibilityRedisCooldownState,
  type RedisEvalClient,
} from "@/lib/redis";
import {
  getTursoCatalogClient,
  resetTursoCatalogClientForTests,
} from "@/lib/turso-catalog";
import { resetTursoCatalogReadinessCacheForTests } from "@/lib/turso-catalog-config";
import { ensureTursoCatalogSchema } from "@/lib/turso-schema.server";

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
  process.env.TURSO_CATALOG_DATABASE_URL = "https://unit-test-l1.turso.io";
  process.env.TURSO_CATALOG_AUTH_TOKEN = "unit-test-l1-token";
  const placeholder = getTursoCatalogClient();
  assert.ok(placeholder, "Expected placeholder Turso catalog singleton entry");
  const ref = globalThis as unknown as {
    __hikariTursoCatalogClientEntry__?: { fingerprint: string; client: Client };
  };
  assert.ok(ref.__hikariTursoCatalogClientEntry__);
  ref.__hikariTursoCatalogClientEntry__.client = client;
}

let mockNeonUrlCounter = 0;

function installMockNeonSql(
  handler: (text: string, params: unknown[]) => Promise<unknown[]>,
): { getCallCount: () => number } {
  let calls = 0;
  mockNeonUrlCounter += 1;
  const mockUrl = `postgres://unit-test-l1:unit-test-l1@127.0.0.1:5432/unit_test_l1_${mockNeonUrlCounter}`;
  process.env.DATABASE_URL = mockUrl;
  const sql = (async <T = Record<string, unknown>>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<T[]> => {
    calls += 1;
    let text = strings[0] ?? "";
    for (let i = 0; i < values.length; i += 1) {
      text += `$${i + 1}${strings[i + 1] ?? ""}`;
    }
    return (await handler(text, values)) as T[];
  }) as unknown as Sql;
  sql.query = async <T = Record<string, unknown>>(
    text: string,
    params: unknown[] = [],
  ): Promise<T[]> => {
    calls += 1;
    return (await handler(text, params)) as T[];
  };
  globalDbRef.__pgPoolUrl__ = mockUrl;
  globalDbRef.__pgSqlPromise__ = Promise.resolve(sql);
  return { getCallCount: () => calls };
}

class MockFenceRedis implements RedisEvalClient {
  store = new Map<string, string>();
  getEnvelopeCalls = 0;
  setEnvelopeCalls = 0;
  invalidateCalls = 0;
  mode: "ok" | "throw" = "ok";

  private bumpGen(key: string): number {
    const next = (Number(this.store.get(key) ?? "0") || 0) + 1;
    this.store.set(key, String(next));
    return next;
  }

  async del(...keys: string[]): Promise<number> {
    let removed = 0;
    for (const k of keys) {
      if (this.store.delete(k)) removed += 1;
    }
    return removed;
  }

  async eval<TArgs extends unknown[], TData = unknown>(
    script: string,
    keys: string[],
    args: TArgs,
  ): Promise<TData> {
    if (this.mode === "throw") {
      throw new Error("Simulated Redis outage");
    }
    const strArgs = (args ?? []).map((a) => String(a));

    if (
      script.includes('redis.call("GET", KEYS[1])') &&
      script.includes("out = { v")
    ) {
      this.getEnvelopeCalls += 1;
      const v = this.store.get(keys[0]) ?? null;
      const out: string[] = [v ? `:${v}` : ""];
      for (let i = 1; i < keys.length; i += 1) {
        out.push(`:${this.store.get(keys[i]) ?? "0"}`);
      }
      return out as TData;
    }

    if (script.includes("currentGen ~= tostring(ARGV[i + 1])")) {
      this.setEnvelopeCalls += 1;
      for (let i = 1; i < keys.length; i += 1) {
        const curGen = this.store.get(keys[i]) ?? "0";
        if (curGen !== strArgs[i + 1]) return ["fenced"] as TData;
      }
      this.store.set(keys[0], strArgs[0]);
      return ["inserted"] as TData;
    }

    if (script.includes('tonumber(ARGV[1])') && script.includes('redis.call("DEL"')) {
      this.invalidateCalls += 1;
      const n = Number(strArgs[0] ?? "0") || 0;
      for (let i = 0; i < Math.min(n, keys.length); i += 1) {
        this.bumpGen(keys[i]);
      }
      for (let i = n; i < keys.length; i += 1) {
        this.store.delete(keys[i]);
      }
      return n as TData;
    }

    throw new Error(`Unsupported Lua script in MockFenceRedis: ${script.slice(0, 80)}`);
  }
}

function makeCatalogRow(
  id: string,
  status: string,
  anilistId = 10101,
): DbCatalogAnimeRow {
  return {
    id,
    title: "Anime Teste L1",
    anilistId,
    malId: 20202,
    kitsuId: null,
    titleRomaji: "Anime Teste L1",
    titleEnglish: "Test Anime L1",
    titleNative: null,
    cover: "https://cdn.example.com/cover.jpg",
    banner: null,
    synopsis: "Sinopse de teste",
    format: "TV",
    status,
    episodesCount: 12,
    year: 2026,
    season: "SPRING",
    genres: ["Action"],
    trailerId: null,
    hidden: false,
    score: 85,
    updatedAt: "2026-12-14T10:00:00.000Z",
    countryOfOrigin: "JP",
    duplicateOfId: null,
    hasEpisode: true,
    hasDubbedEpisode: false,
  };
}

async function seedTursoCatalogRow(
  client: Client,
  id: string,
  status: string,
): Promise<void> {
  await ensureTursoCatalogSchema({ clientOverride: client });
  const nowIso = new Date().toISOString();
  await client.execute({
    sql: `INSERT OR REPLACE INTO "catalog_anime" (
      "id", "title", "anilistId", "malId", "title_norm", "search_blob",
      "format", "status", "episodesCount", "year", "season", "genres",
      "hidden", "country_of_origin", "createdAt", "updatedAt"
    ) VALUES (?, 'Anime Teste L1', 10101, 20202, 'anime teste l1', 'anime teste l1',
      'TV', ?, 12, 2026, 'SPRING', '["Action"]', 0, 'JP', ?, ?)`,
    args: [id, status, nowIso, nowIso],
  });
}

async function flushMicrotasks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 15));
}

beforeEach(() => {
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.UPSTASH_REDIS_REST_TOKEN;
  catalogIndexRedisCooldownState.cooldownUntil = 0;
  visibilityRedisCooldownState.cooldownUntil = 0;
  resetRedisClientInstancesForTests();
  resetTursoCatalogReadinessCacheForTests();
  resetCacheMetricsForTests();
  invalidateCatalogIndex({ sourceScope: "turso" });
  invalidateCatalogIndex({ sourceScope: "neon" });
});

afterEach(async () => {
  invalidateCatalogIndex({ sourceScope: "turso" });
  invalidateCatalogIndex({ sourceScope: "neon" });
  resetTursoCatalogClientForTests();
  resetTursoCatalogReadinessCacheForTests();
  resetRedisClientInstancesForTests();
  restoreEnvironment();
  while (openClients.length > 0) {
    const client = openClients.pop();
    try {
      client?.close();
    } catch {
      // ignore close errors in cleanup
    }
  }
});

test("1. Outra instância invalida Redis e grava FINISHED: instância com L1 RELEASING adota FINISHED imediatamente sem esperar TTL", async () => {
  const turso = createMemoryTursoClient();
  installMockTursoClient(turso);
  const neonGuard = installMockNeonSql(async () => {
    throw new Error("Neon não deve ser consultado quando sourceOverride=turso");
  });
  await seedTursoCatalogRow(turso, "anime-status-1", "RELEASING");

  const redis = new MockFenceRedis();

  // Instância A aquece L1 e dispara escrita de RELEASING no Redis (gen = 0)
  const firstIndex = await loadCatalogIndex({
    redisOverride: redis,
    sourceOverride: "turso",
  });
  assert.ok(firstIndex);
  assert.equal(firstIndex.byId.get("anime-status-1")?.status, "RELEASING");
  await flushMicrotasks();
  assert.equal(redis.setEnvelopeCalls, 1);

  // Instância B salva FINISHED, invalida Redis (gen -> 1) e repopula Redis com FINISHED
  await invalidateRedisCatalogIndex(redis, "turso");
  const writeRes = await setRedisCatalogIndexWithFence(
    [makeCatalogRow("anime-status-1", "FINISHED")],
    ["1", "0"],
    { redisOverride: redis, sourceScope: "turso" },
  );
  assert.equal(writeRes, "inserted");

  // Ainda dentro da janela de 180s do L1 da Instância A: deve descartar L1 RELEASING e adotar FINISHED do Redis
  resetCacheMetricsForTests();
  const secondIndex = await loadCatalogIndex({
    redisOverride: redis,
    sourceOverride: "turso",
  });
  assert.ok(secondIndex);
  assert.equal(secondIndex.byId.get("anime-status-1")?.status, "FINISHED");

  const metricsAfterSync = getCacheMetricsSnapshot();
  assert.equal(metricsAfterSync.l2Hits, 1);
  assert.equal(metricsAfterSync.l1Hits, 0);
  assert.equal(metricsAfterSync.dbQueriesByDomain.catalog.count, 0);
  assert.equal(neonGuard.getCallCount(), 0);

  // Chamada seguinte na mesma geração/envelope volta a ser l1_hit puro já com FINISHED
  const thirdIndex = await loadCatalogIndex({
    redisOverride: redis,
    sourceOverride: "turso",
  });
  assert.equal(thirdIndex, secondIndex);
  assert.equal(thirdIndex?.byId.get("anime-status-1")?.status, "FINISHED");
  const metricsAfterSteady = getCacheMetricsSnapshot();
  assert.equal(metricsAfterSteady.l1Hits, 1);
  assert.equal(metricsAfterSteady.l2Hits, 1);
});

test("2. Mesmo gen e mesmo cachedAt no Redis mantém l1_hit puro sem reconstruir CatalogIndex", async () => {
  const turso = createMemoryTursoClient();
  installMockTursoClient(turso);
  installMockNeonSql(async () => []);
  await seedTursoCatalogRow(turso, "anime-steady-1", "RELEASING");

  const redis = new MockFenceRedis();
  const first = await loadCatalogIndex({
    redisOverride: redis,
    sourceOverride: "turso",
  });
  assert.ok(first);
  await flushMicrotasks();

  resetCacheMetricsForTests();
  const second = await loadCatalogIndex({
    redisOverride: redis,
    sourceOverride: "turso",
  });
  const third = await loadCatalogIndex({
    redisOverride: redis,
    sourceOverride: "turso",
  });

  assert.equal(second, first);
  assert.equal(third, first);

  const metrics = getCacheMetricsSnapshot();
  assert.equal(metrics.l1Hits, 2);
  assert.equal(metrics.l2Hits, 0);
  assert.equal(metrics.rebuilds, 0);
  assert.equal(metrics.dbQueriesByDomain.catalog.count, 0);
});

test("3. Invalidação no Redis sem repovoamento (status === miss) limpa L1, evita leitura duplicada no Redis e recarrega do banco", async () => {
  const turso = createMemoryTursoClient();
  installMockTursoClient(turso);
  installMockNeonSql(async () => []);
  await seedTursoCatalogRow(turso, "anime-miss-1", "RELEASING");

  const redis = new MockFenceRedis();
  const initial = await loadCatalogIndex({
    redisOverride: redis,
    sourceOverride: "turso",
  });
  assert.equal(initial?.byId.get("anime-miss-1")?.status, "RELEASING");
  await flushMicrotasks();

  // Outra instância atualiza banco e apenas invalida Redis (sem repovoar ainda)
  await seedTursoCatalogRow(turso, "anime-miss-1", "FINISHED");
  await invalidateRedisCatalogIndex(redis, "turso");

  redis.getEnvelopeCalls = 0;
  redis.setEnvelopeCalls = 0;
  resetCacheMetricsForTests();

  const reloaded = await loadCatalogIndex({
    redisOverride: redis,
    sourceOverride: "turso",
  });
  await flushMicrotasks();

  assert.equal(reloaded?.byId.get("anime-miss-1")?.status, "FINISHED");
  assert.equal(
    redis.getEnvelopeCalls,
    1,
    "Deve reutilizar prefetchedRedisMiss sem executar uma segunda leitura no Redis",
  );
  assert.equal(redis.setEnvelopeCalls, 1);

  const metrics = getCacheMetricsSnapshot();
  assert.equal(metrics.l2Misses, 1);
  assert.equal(metrics.rebuilds, 1);
  assert.equal(metrics.dbQueriesByDomain.catalog.count, 1);
  assert.equal(metrics.dbQueriesByOrigin.turso, 1);
  assert.equal(metrics.dbQueriesByOrigin.neon, 0);
});

test("4. Indisponibilidade ou erro do Redis preserva fail-open do L1 e recupera ao retorno do Redis com nova geração", async () => {
  const turso = createMemoryTursoClient();
  installMockTursoClient(turso);
  installMockNeonSql(async () => []);
  await seedTursoCatalogRow(turso, "anime-failopen-1", "RELEASING");

  // L1 é populado durante indisponibilidade do Redis (gens: null)
  const outageIndex = await loadCatalogIndex({
    redisOverride: null,
    sourceOverride: "turso",
  });
  assert.equal(outageIndex?.byId.get("anime-failopen-1")?.status, "RELEASING");

  // Enquanto Redis lança erro/fica indisponível, L1 válido continua atendendo em fail-open
  const failingRedis = new MockFenceRedis();
  failingRedis.mode = "throw";
  resetCacheMetricsForTests();
  const failOpenHit = await loadCatalogIndex({
    redisOverride: failingRedis,
    sourceOverride: "turso",
  });
  assert.equal(failOpenHit, outageIndex);
  assert.equal(getCacheMetricsSnapshot().l1Hits, 1);

  // Redis volta ao ar com dado atualizado (FINISHED)
  catalogIndexRedisCooldownState.cooldownUntil = 0;
  const recoveredRedis = new MockFenceRedis();
  await invalidateRedisCatalogIndex(recoveredRedis, "turso");
  await setRedisCatalogIndexWithFence(
    [makeCatalogRow("anime-failopen-1", "FINISHED")],
    ["1", "0"],
    { redisOverride: recoveredRedis, sourceScope: "turso" },
  );

  resetCacheMetricsForTests();
  const recoveredIndex = await loadCatalogIndex({
    redisOverride: recoveredRedis,
    sourceOverride: "turso",
  });
  assert.equal(recoveredIndex?.byId.get("anime-failopen-1")?.status, "FINISHED");
  assert.equal(getCacheMetricsSnapshot().l2Hits, 1);
});

test("5. Isolamento Neon vs Turso: leitura por fonte não cruza backends nem mistura gerações", async () => {
  const turso = createMemoryTursoClient();
  installMockTursoClient(turso);
  await seedTursoCatalogRow(turso, "anime-iso-turso", "RELEASING");

  let neonStatus = "RELEASING";
  const neonMock = installMockNeonSql(async () => [
    makeCatalogRow("anime-iso-neon", neonStatus, 55555),
  ]);

  const redis = new MockFenceRedis();

  // Fonte neon consulta apenas Neon
  const neonFirst = await loadCatalogIndex({
    redisOverride: redis,
    sourceOverride: "neon",
  });
  assert.equal(neonFirst?.byId.get("anime-iso-neon")?.status, "RELEASING");
  assert.equal(neonFirst?.byId.has("anime-iso-turso"), false);
  assert.equal(neonMock.getCallCount(), 1);
  await flushMicrotasks();

  // Outra instância invalida Redis no escopo neon e grava FINISHED
  neonStatus = "FINISHED";
  await invalidateRedisCatalogIndex(redis, "neon");
  await setRedisCatalogIndexWithFence(
    [makeCatalogRow("anime-iso-neon", "FINISHED", 55555)],
    ["1", "0"],
    { redisOverride: redis, sourceScope: "neon" },
  );

  const neonSecond = await loadCatalogIndex({
    redisOverride: redis,
    sourceOverride: "neon",
  });
  assert.equal(neonSecond?.byId.get("anime-iso-neon")?.status, "FINISHED");
  assert.equal(neonMock.getCallCount(), 1);

  // Fonte turso permanece isolada e nunca chama Neon
  const callsBeforeTurso = neonMock.getCallCount();
  const tursoFirst = await loadCatalogIndex({
    redisOverride: redis,
    sourceOverride: "turso",
  });
  assert.equal(tursoFirst?.byId.get("anime-iso-turso")?.status, "RELEASING");
  assert.equal(tursoFirst?.byId.has("anime-iso-neon"), false);
  assert.equal(neonMock.getCallCount(), callsBeforeTurso);
});

test("6. Concorrência pós-invalidação: 5 chamadas simultâneas compartilham 1 singleflight no banco", async () => {
  const turso = createMemoryTursoClient();
  installMockTursoClient(turso);
  let neonStatusCurrent = "RELEASING";
  let neonQueries = 0;
  installMockNeonSql(async () => {
    neonQueries += 1;
    await new Promise((resolve) => setTimeout(resolve, 25));
    return [makeCatalogRow("anime-sf-1", neonStatusCurrent, 77777)];
  });

  const redis = new MockFenceRedis();

  const warm = await loadCatalogIndex({
    redisOverride: redis,
    sourceOverride: "neon",
  });
  assert.equal(warm?.byId.get("anime-sf-1")?.status, "RELEASING");
  assert.equal(neonQueries, 1);
  await flushMicrotasks();

  // Atualiza dado e invalida L2 (Redis miss)
  neonStatusCurrent = "FINISHED";
  await invalidateRedisCatalogIndex(redis, "neon");

  neonQueries = 0;
  const results = await Promise.all(
    Array.from({ length: 5 }, () =>
      loadCatalogIndex({
        redisOverride: redis,
        sourceOverride: "neon",
      }),
    ),
  );
  await flushMicrotasks();

  assert.equal(neonQueries, 1, "Singleflight deve executar apenas 1 consulta SQL");
  for (const res of results) {
    assert.equal(res?.byId.get("anime-sf-1")?.status, "FINISHED");
  }
});

test("7. Expiração do TTL de 180s do L1 força revalidação mesmo com mesma geração no Redis", async () => {
  const turso = createMemoryTursoClient();
  installMockTursoClient(turso);
  installMockNeonSql(async () => []);
  await seedTursoCatalogRow(turso, "anime-ttl-1", "RELEASING");

  const realDateNow = Date.now;
  let fakeNow = 1_700_000_000_000;
  Date.now = () => fakeNow;

  try {
    const redis = new MockFenceRedis();
    const initial = await loadCatalogIndex({
      redisOverride: redis,
      sourceOverride: "turso",
    });
    assert.equal(initial?.byId.get("anime-ttl-1")?.status, "RELEASING");
    await flushMicrotasks();

    // Avança 181 segundos (> 180s TTL do L1) mantendo Redis na mesma geração
    fakeNow += 181_000;
    resetCacheMetricsForTests();

    const afterTtl = await loadCatalogIndex({
      redisOverride: redis,
      sourceOverride: "turso",
    });
    assert.equal(afterTtl?.byId.get("anime-ttl-1")?.status, "RELEASING");

    const metrics = getCacheMetricsSnapshot();
    assert.equal(metrics.l1Hits, 0);
    assert.equal(metrics.l2Hits, 1);
    assert.equal(metrics.dbQueriesByDomain.catalog.count, 0);
  } finally {
    Date.now = realDateNow;
  }
});

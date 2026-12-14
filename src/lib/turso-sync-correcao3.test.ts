import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { createClient } from "@libsql/client/node";
import type { Client } from "@libsql/client/web";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { type Sql } from "@/lib/db";
import { executeAdminUpsertCatalogAnime } from "@/lib/catalog-admin-ops.server";
import { handlePostCatalogAnime } from "@/routes/api/admin/catalog-anime";
import { domainCaches } from "@/lib/api";
import { loadTursoCatalogIndexRows } from "@/lib/turso-catalog-read.server";
import {
  getHeroRedisKey,
  getHomeTrendingRedisKey,
  HOME_RECENTLY_ADDED_REDIS_KEY,
  resolveCatalogScopedRedisKey,
  setRedisCatalogEpisodesWithFence,
  type RedisEvalClient,
} from "@/lib/redis";
import {
  TURSO_SYNC_LOCK_KEY,
  readTursoSyncPendingRecovery,
  runTursoCatalogRecoverySync,
  syncCatalogNeonToTurso,
  triggerReliableTursoCatalogSync,
  type TursoSyncRedisLike,
  type TursoSyncRunResult,
} from "@/lib/turso-sync.server";
import { resetTursoCatalogClientForTests } from "@/lib/turso-catalog";
import { resetTursoCatalogReadinessCacheForTests } from "@/lib/turso-catalog-config";

const DETAIL_REDIS_KEY_PREFIX = "hikari:catalog:detail:v1:";
const DETAIL_GLOBAL_GEN_KEY = "hikari:catalog:detail:gen:global:v1";
const DETAIL_ID_GEN_PREFIX = "hikari:catalog:detail:gen:id:v1:";
const CATALOG_INDEX_REDIS_KEY = "hikari:catalog:index:v2";
const SEARCH_REDIS_GEN_KEY = "hikari:catalog:search:gen:v1";

const openTursoClients: Client[] = [];
const openPgInstances: PGlite[] = [];

function createMemoryTursoClient(): Client {
  const client = createClient({ url: ":memory:" }) as unknown as Client;
  openTursoClients.push(client);
  return client;
}

async function createMemoryNeonPg(): Promise<{
  pg: PGlite;
  sql: Sql;
  withTx: <T>(cb: (tx: Sql) => Promise<T>) => Promise<T>;
}> {
  const pg = new PGlite({ extensions: { pg_trgm } });
  await pg.waitReady;
  openPgInstances.push(pg);

  const migrationsDir = path.resolve(process.cwd(), "migrations");
  const sqlFiles = fs
    .readdirSync(migrationsDir)
    .filter((f) => /^\d+.*\.sql$/i.test(f))
    .sort();

  for (const file of sqlFiles) {
    const content = fs.readFileSync(path.join(migrationsDir, file), "utf8");
    await pg.exec(content);
  }

  const wrapExec = (exec: {
    query: <T = Record<string, unknown>>(
      text: string,
      params?: unknown[],
    ) => Promise<{ rows: T[] }>;
  }): Sql => {
    const fn = (async <T = Record<string, unknown>>(
      strings: TemplateStringsArray,
      ...values: unknown[]
    ): Promise<T[]> => {
      const text = strings.reduce(
        (acc, part, idx) => acc + part + (idx < values.length ? `$${idx + 1}` : ""),
        "",
      );
      const res = await exec.query<T>(text, values);
      return res.rows;
    }) as unknown as Sql;

    fn.query = async <T = Record<string, unknown>>(
      text: string,
      params?: unknown[],
    ): Promise<T[]> => {
      const res = await exec.query<T>(text, params);
      return res.rows;
    };

    fn.transaction = <T>(cb: (tx: Sql) => Promise<T>) =>
      pg.transaction((tx) => cb(wrapExec(tx)));

    return fn;
  };

  const sql = wrapExec(pg);
  const withTx = <T>(cb: (tx: Sql) => Promise<T>) =>
    pg.transaction((tx) => cb(wrapExec(tx)));

  return { pg, sql, withTx };
}

function createCorrecao3RedisMock(): {
  redis: TursoSyncRedisLike & RedisEvalClient;
  store: Map<string, string>;
  calls: string[];
  getFailEvalDomains: () => boolean;
  setFailEval: (fail: boolean) => void;
} {
  const store = new Map<string, string>();
  const calls: string[] = [];
  let failEval = false;

  const bumpGen = (key: string): number => {
    const next = (Number(store.get(key) ?? "0") || 0) + 1;
    store.set(key, String(next));
    return next;
  };

  const redis: TursoSyncRedisLike & RedisEvalClient = {
    async set(key, value, opts) {
      calls.push(`SET:${key}`);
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
    async eval<TArgs extends unknown[], TData = unknown>(
      script: string,
      keys: string[],
      args: TArgs,
    ): Promise<TData> {
      const strArgs = (args ?? []).map((a) => String(a));

      // Lock renew / release Lua
      if (
        keys.length === 1 &&
        keys[0] === TURSO_SYNC_LOCK_KEY &&
        script.includes("EXPIRE")
      ) {
        calls.push(`EVAL_RENEW:${keys[0]}`);
        return (store.get(keys[0]) === strArgs[0] ? 1 : 0) as TData;
      }
      if (
        keys.length === 1 &&
        keys[0] === TURSO_SYNC_LOCK_KEY &&
        script.includes('redis.call("DEL"')
      ) {
        calls.push(`EVAL_RELEASE:${keys[0]}`);
        if (store.get(keys[0]) === strArgs[0]) {
          store.delete(keys[0]);
          return 1 as TData;
        }
        return 0 as TData;
      }

      if (failEval) {
        throw new Error("Simulated Redis EVAL error");
      }

      // Fenced GET
      if (
        script.includes('redis.call("GET", KEYS[1])') &&
        script.includes("out = { v")
      ) {
        const v = store.get(keys[0]) ?? null;
        const out: string[] = [v ? `:${v}` : ""];
        for (let i = 1; i < keys.length; i += 1) {
          out.push(`:${store.get(keys[i]) ?? "0"}`);
        }
        return out as TData;
      }

      // Fenced SET
      if (script.includes("currentGen ~= tostring(ARGV[i + 1])")) {
        for (let i = 1; i < keys.length; i += 1) {
          const curGen = store.get(keys[i]) ?? "0";
          const expectedGen = strArgs[i + 1];
          if (curGen !== expectedGen) {
            return ["fenced"] as TData;
          }
        }
        store.set(keys[0], strArgs[0]);
        return ["inserted"] as TData;
      }

      // invalidateRedisWithGenKeys / multi-key bump+del
      if (
        script.includes("tonumber(ARGV[1])") &&
        script.includes('redis.call("DEL"')
      ) {
        const n = Number(strArgs[0] ?? "0") || 0;
        for (let i = 0; i < Math.min(n, keys.length); i += 1) {
          calls.push(`INCR_GEN:${keys[i]}`);
          bumpGen(keys[i]);
        }
        for (let i = n; i < keys.length; i += 1) {
          calls.push(`DEL_CACHE:${keys[i]}`);
          store.delete(keys[i]);
        }
        return n as TData;
      }

      // INCR + DEL pair
      if (
        script.includes('redis.call("INCR", KEYS[1])') &&
        script.includes('redis.call("DEL", KEYS[2])')
      ) {
        calls.push(`INCR_GEN:${keys[0]}`);
        const next = bumpGen(keys[0]);
        if (keys[1]) {
          calls.push(`DEL_CACHE:${keys[1]}`);
          store.delete(keys[1]);
        }
        return `:${next}` as TData;
      }

      // Simple INCR only
      if (script.includes('redis.call("INCR", KEYS[1])')) {
        calls.push(`INCR_GEN:${keys[0]}`);
        return `:${bumpGen(keys[0])}` as TData;
      }

      return 0 as TData;
    },
  };

  return {
    redis,
    store,
    calls,
    getFailEvalDomains: () => failEval,
    setFailEval: (fail: boolean) => {
      failEval = fail;
    },
  };
}

async function seedReleasingAnimeInNeon(
  sql: Sql,
  animeId: string,
  updatedAtIso = "2026-06-01T10:00:00.000Z",
) {
  await sql.query(
    `INSERT INTO "catalog_anime" (
       "id", "title", "titleRomaji", "status", "format", "year", "hidden", "createdAt", "updatedAt"
     ) VALUES ($1, $2, $3, $4, $5, $6, false, $7::timestamptz, $7::timestamptz);`,
    [animeId, "Correção 3 Anime", "Correção 3 Anime", "RELEASING", "TV", 2026, updatedAtIso],
  );
}

describe("Correção 3 — Consistência Neon → Turso & Isolamento de Caches", () => {
  const prevReadSource = process.env.HIKARI_CATALOG_READ_SOURCE;
  const prevSyncEnabled = process.env.TURSO_CATALOG_SYNC_ENABLED;

  afterEach(async () => {
    if (prevReadSource === undefined) {
      delete process.env.HIKARI_CATALOG_READ_SOURCE;
    } else {
      process.env.HIKARI_CATALOG_READ_SOURCE = prevReadSource;
    }
    if (prevSyncEnabled === undefined) {
      delete process.env.TURSO_CATALOG_SYNC_ENABLED;
    } else {
      process.env.TURSO_CATALOG_SYNC_ENABLED = prevSyncEnabled;
    }
    domainCaches.get("detail")?.clear();
    resetTursoCatalogReadinessCacheForTests();
    resetTursoCatalogClientForTests();
    while (openTursoClients.length > 0) {
      const c = openTursoClients.pop();
      c?.close();
    }
    while (openPgInstances.length > 0) {
      const pg = openPgInstances.pop();
      await pg?.close();
    }
  });

  it("1 & 2. Neon RELEASING → FINISHED: Neon não invalida cache Turso; Turso sincroniza FINISHED e invalida apenas escopo turso pós-commit", async () => {
    const { sql, withTx } = await createMemoryNeonPg();
    const tursoClient = createMemoryTursoClient();
    const { redis, store } = createCorrecao3RedisMock();
    const animeId = "c3-anime-1";

    await seedReleasingAnimeInNeon(sql, animeId);

    // Sync inicial: Neon -> Turso com RELEASING
    const initialSync = await syncCatalogNeonToTurso({
      allowExecutionForTest: true,
      clientOverride: tursoClient,
      neonSql: sql,
      redisClient: redis,
      cacheInvalidationRedisOverride: redis,
    });
    assert.equal(initialSync.ok, true);

    const beforeRows = await loadTursoCatalogIndexRows({
      clientOverride: tursoClient,
      bypassReadinessCheck: true,
    });
    assert.equal(beforeRows.find((r) => r.id === animeId)?.status, "RELEASING");

    // Popular caches Neon e Turso (Redis L2) antes do save administrativo
    const neonDetailKey = resolveCatalogScopedRedisKey(
      `${DETAIL_REDIS_KEY_PREFIX}${animeId}`,
      "neon",
    );
    const tursoDetailKey = resolveCatalogScopedRedisKey(
      `${DETAIL_REDIS_KEY_PREFIX}${animeId}`,
      "turso",
    );
    const neonDetailGenKey = resolveCatalogScopedRedisKey(
      `${DETAIL_ID_GEN_PREFIX}${animeId}`,
      "neon",
    );
    const tursoDetailGenKey = resolveCatalogScopedRedisKey(
      `${DETAIL_ID_GEN_PREFIX}${animeId}`,
      "turso",
    );
    const neonIndexKey = resolveCatalogScopedRedisKey(CATALOG_INDEX_REDIS_KEY, "neon");
    const tursoIndexKey = resolveCatalogScopedRedisKey(CATALOG_INDEX_REDIS_KEY, "turso");
    const neonSearchGenKey = resolveCatalogScopedRedisKey(SEARCH_REDIS_GEN_KEY, "neon");
    const tursoSearchGenKey = resolveCatalogScopedRedisKey(SEARCH_REDIS_GEN_KEY, "turso");
    const neonTrendingKey = getHomeTrendingRedisKey(undefined, "neon");
    const tursoTrendingKey = getHomeTrendingRedisKey(undefined, "turso");
    const neonHeroKey = getHeroRedisKey(undefined, "neon");
    const tursoHeroKey = getHeroRedisKey(undefined, "turso");
    const neonRecentKey = resolveCatalogScopedRedisKey(HOME_RECENTLY_ADDED_REDIS_KEY, "neon");
    const tursoRecentKey = resolveCatalogScopedRedisKey(HOME_RECENTLY_ADDED_REDIS_KEY, "turso");

    store.set(neonDetailGenKey, "1");
    store.set(tursoDetailGenKey, "1");
    store.set(resolveCatalogScopedRedisKey(DETAIL_GLOBAL_GEN_KEY, "neon"), "1");
    store.set(resolveCatalogScopedRedisKey(DETAIL_GLOBAL_GEN_KEY, "turso"), "1");
    store.set(neonSearchGenKey, "1");
    store.set(tursoSearchGenKey, "1");
    store.set(neonIndexKey, '{"rows":[{"status":"RELEASING"}]}');
    store.set(tursoIndexKey, '{"rows":[{"status":"RELEASING"}]}');
    store.set(neonTrendingKey, '{"items":[]}');
    store.set(tursoTrendingKey, '{"items":[]}');
    store.set(neonHeroKey, '{"items":[]}');
    store.set(tursoHeroKey, '{"items":[]}');
    store.set(neonRecentKey, '{"items":[]}');
    store.set(tursoRecentKey, '{"items":[]}');

    store.set(neonDetailKey, '{"id":"c3-anime-1","status":"RELEASING"}');
    store.set(tursoDetailKey, '{"id":"c3-anime-1","status":"RELEASING"}');
    await setRedisCatalogEpisodesWithFence(
      animeId,
      { animeId, seasons: [], episodes: [] },
      [animeId],
      ["0", "0"],
      { redisOverride: redis, sourceScope: "neon" },
    );
    await setRedisCatalogEpisodesWithFence(
      animeId,
      { animeId, seasons: [], episodes: [] },
      [animeId],
      ["0", "0"],
      { redisOverride: redis, sourceScope: "turso" },
    );

    const tursoDetailBeforeNeonSave = store.get(tursoDetailKey);
    const tursoDetailGenBeforeNeonSave = store.get(tursoDetailGenKey);

    // Admin salva "FINISHED" no Neon CORE
    await executeAdminUpsertCatalogAnime(
      {
        id: animeId,
        title: "Correção 3 Anime",
        status: "FINISHED",
      },
      {
        redisOverride: redis,
        withTransactionOverride: withTx,
      },
    );

    // Verificação crítica: Neon invalidado; Turso NÃO invalidado prematuramente
    assert.equal(store.has(neonDetailKey), false, "Cache Neon detail deve ser invalidado após save Neon");
    assert.equal(store.has(neonIndexKey), false, "Cache Neon index deve ser invalidado após save Neon");
    assert.equal(store.has(neonTrendingKey), false);
    assert.equal(store.has(neonHeroKey), false);
    assert.equal(store.has(neonRecentKey), false);
    assert.ok(Number(store.get(neonSearchGenKey)) > 1);

    assert.equal(
      store.get(tursoDetailKey),
      tursoDetailBeforeNeonSave,
      "Cache Turso detail NÃO pode ser invalidado prematuramente no save Neon",
    );
    assert.equal(
      store.get(tursoDetailGenKey),
      tursoDetailGenBeforeNeonSave,
      "Gen key Turso NÃO pode avançar prematuramente no save Neon",
    );
    assert.equal(store.has(tursoIndexKey), true, "Cache Turso index deve permanecer até commit Turso");
    assert.equal(store.has(tursoTrendingKey), true);
    assert.equal(store.has(tursoHeroKey), true);
    assert.equal(store.has(tursoRecentKey), true);
    assert.equal(store.get(tursoSearchGenKey), "1");

    // Re-popular chave sentinel no escopo Neon para comprovar que a etapa Turso NÃO toca no Neon
    const neonDetailSentinel = '{"sentinel":"fresh-neon"}';
    const neonIndexSentinel = '{"sentinel":"fresh-neon-index"}';
    store.set(neonDetailKey, neonDetailSentinel);
    store.set(neonIndexKey, neonIndexSentinel);
    store.set(neonTrendingKey, '{"sentinel":"fresh-neon-trending"}');
    const neonGenBeforeTursoSync = store.get(neonDetailGenKey);
    const neonSearchGenBeforeTursoSync = store.get(neonSearchGenKey);

    // Sincronização Neon -> Turso propaga "FINISHED" e invalida somente caches Turso
    const syncOutcome = await triggerReliableTursoCatalogSync({
      trigger: "test_neon_to_turso_finished",
      animeIds: [animeId],
      syncOptions: {
        allowExecutionForTest: true,
        clientOverride: tursoClient,
        neonSql: sql,
        redisClient: redis,
        cacheInvalidationRedisOverride: redis,
        envOverride: {
          HIKARI_CATALOG_READ_SOURCE: "turso",
          TURSO_CATALOG_SYNC_ENABLED: "true",
        },
      },
    });

    assert.equal(syncOutcome.mode, "awaited");
    assert.equal(syncOutcome.synced, true);
    assert.equal(syncOutcome.tursoSynced, true);
    assert.equal(syncOutcome.confirmed, true);
    assert.equal(syncOutcome.cacheInvalidated, true);
    assert.equal(syncOutcome.recoveryPending, false);
    assert.equal(syncOutcome.staleReadRisk, false);

    // Turso atualizado com "FINISHED"
    const afterRows = await loadTursoCatalogIndexRows({
      clientOverride: tursoClient,
      bypassReadinessCheck: true,
    });
    assert.equal(afterRows.find((r) => r.id === animeId)?.status, "FINISHED");

    // Caches Turso invalidados SOMENTE após commit confirmado
    assert.equal(store.has(tursoDetailKey), false);
    assert.equal(store.has(tursoIndexKey), false);
    assert.equal(store.has(tursoTrendingKey), false);
    assert.equal(store.has(tursoHeroKey), false);
    assert.equal(store.has(tursoRecentKey), false);
    assert.ok(Number(store.get(tursoDetailGenKey)) > Number(tursoDetailGenBeforeNeonSave));
    assert.ok(Number(store.get(tursoSearchGenKey)) > 1);

    // Caches Neon preservados pela etapa Turso
    assert.equal(store.get(neonDetailKey), neonDetailSentinel);
    assert.equal(store.get(neonIndexKey), neonIndexSentinel);
    assert.equal(store.get(neonTrendingKey), '{"sentinel":"fresh-neon-trending"}');
    assert.equal(store.get(neonDetailGenKey), neonGenBeforeTursoSync);
    assert.equal(store.get(neonSearchGenKey), neonSearchGenBeforeTursoSync);
  });

  it("3 & 4. Falha antes do commit Turso não invalida cache Turso e preserva pendência; recovery atualiza Turso e invalida pós-commit", async () => {
    const { sql, withTx } = await createMemoryNeonPg();
    const tursoClient = createMemoryTursoClient();
    const { redis, store } = createCorrecao3RedisMock();
    const animeId = "c3-anime-fail-recover";

    await seedReleasingAnimeInNeon(sql, animeId);
    const initial = await syncCatalogNeonToTurso({
      allowExecutionForTest: true,
      clientOverride: tursoClient,
      neonSql: sql,
      redisClient: redis,
      cacheInvalidationRedisOverride: redis,
    });
    assert.equal(initial.ok, true);

    const tursoDetailKey = resolveCatalogScopedRedisKey(
      `${DETAIL_REDIS_KEY_PREFIX}${animeId}`,
      "turso",
    );
    const tursoDetailGenKey = resolveCatalogScopedRedisKey(
      `${DETAIL_ID_GEN_PREFIX}${animeId}`,
      "turso",
    );
    const tursoIndexKey = resolveCatalogScopedRedisKey(CATALOG_INDEX_REDIS_KEY, "turso");
    store.set(tursoDetailGenKey, "1");
    store.set(resolveCatalogScopedRedisKey(DETAIL_GLOBAL_GEN_KEY, "turso"), "1");
    store.set(tursoDetailKey, '{"status":"RELEASING"}');
    store.set(tursoIndexKey, '{"rows":[{"status":"RELEASING"}]}');

    // Admin salva FINISHED no Neon
    await executeAdminUpsertCatalogAnime(
      { id: animeId, title: "Correção 3 Anime", status: "FINISHED" },
      { redisOverride: redis, withTransactionOverride: withTx },
    );

    // Proxy Turso que falha exatamente no batch de gravação do anime (simula queda do Turso antes do commit)
    const failingTursoClient = new Proxy(tursoClient, {
      get(target, prop) {
        if (prop === "batch") {
          return async (stmts: Array<{ sql?: string }>) => {
            const hasAnimeWrite = stmts.some(
              (s) => typeof s.sql === "string" && s.sql.includes('INSERT INTO "catalog_anime"'),
            );
            if (hasAnimeWrite) {
              throw new Error("Simulated Turso write outage before commit");
            }
            return target.batch(stmts as never);
          };
        }
        const val = Reflect.get(target, prop);
        return typeof val === "function" ? val.bind(target) : val;
      },
    }) as Client;

    const failedTrigger = await triggerReliableTursoCatalogSync({
      trigger: "test_turso_failure",
      animeIds: [animeId],
      syncOptions: {
        allowExecutionForTest: true,
        clientOverride: failingTursoClient,
        neonSql: sql,
        redisClient: redis,
        cacheInvalidationRedisOverride: redis,
        maxTransientRetries: 0,
        envOverride: {
          HIKARI_CATALOG_READ_SOURCE: "turso",
          TURSO_CATALOG_SYNC_ENABLED: "true",
        },
      },
    });

    assert.equal(failedTrigger.synced, false);
    assert.equal(failedTrigger.tursoSynced, false);
    assert.equal(failedTrigger.confirmed, false);
    assert.equal(failedTrigger.recoveryPending, true);
    assert.equal(failedTrigger.staleReadRisk, true);
    assert.equal(failedTrigger.result?.ok, false);

    // Cache Turso NÃO foi invalidado pois nenhum commit aconteceu no Turso!
    assert.equal(store.get(tursoDetailKey), '{"status":"RELEASING"}');
    assert.equal(store.get(tursoIndexKey), '{"rows":[{"status":"RELEASING"}]}');
    assert.equal(store.get(tursoDetailGenKey), "1");

    // Pendência de recuperação foi preservada no Redis
    const pending = await readTursoSyncPendingRecovery(redis);
    assert.ok(pending);
    assert.equal(pending.pending, true);
    assert.ok(pending.animeIds.includes(animeId));

    // Leitura Turso ainda mostra RELEASING
    const stillOld = await loadTursoCatalogIndexRows({
      clientOverride: tursoClient,
      bypassReadinessCheck: true,
    });
    assert.equal(stillOld.find((r) => r.id === animeId)?.status, "RELEASING");

    // Reexecução da pendência com Turso saudável
    const recovered = await runTursoCatalogRecoverySync({
      syncOptions: {
        allowExecutionForTest: true,
        clientOverride: tursoClient,
        neonSql: sql,
        redisClient: redis,
        cacheInvalidationRedisOverride: redis,
      },
    });
    assert.equal(recovered.ok, true);
    assert.equal(recovered.reason, "recovered");
    assert.equal(recovered.result?.cacheInvalidation?.ok, true);

    // Pendência limpa, cache Turso invalidado após commit, Turso agora está FINISHED
    assert.equal(await readTursoSyncPendingRecovery(redis), null);
    assert.equal(store.has(tursoDetailKey), false);
    assert.equal(store.has(tursoIndexKey), false);
    assert.ok(Number(store.get(tursoDetailGenKey)) > 1);

    const updatedRows = await loadTursoCatalogIndexRows({
      clientOverride: tursoClient,
      bypassReadinessCheck: true,
    });
    assert.equal(updatedRows.find((r) => r.id === animeId)?.status, "FINISHED");
  });

  it("5. Isolamento de L1 compartilhada (domainCaches): sync Turso preserva L1 quando readSource=neon e limpa quando readSource=turso", async () => {
    const { sql, withTx } = await createMemoryNeonPg();
    const tursoClient = createMemoryTursoClient();
    const { redis } = createCorrecao3RedisMock();
    const animeId = "c3-anime-l1";

    await seedReleasingAnimeInNeon(sql, animeId);
    await syncCatalogNeonToTurso({
      allowExecutionForTest: true,
      clientOverride: tursoClient,
      neonSql: sql,
      redisClient: redis,
      cacheInvalidationRedisOverride: redis,
    });

    if (!domainCaches.has("detail")) {
      domainCaches.set("detail", new Map());
    }
    const detailL1 = domainCaches.get("detail")!;

    // Caso A: readSource=neon -> etapa Turso NÃO deve derrubar L1 do Neon
    detailL1.set(`detail:v7:${animeId}`, { at: Date.now(), data: { id: animeId, status: "RELEASING" } });
    await executeAdminUpsertCatalogAnime(
      { id: animeId, title: "Correção 3 Anime", status: "FINISHED" },
      { redisOverride: redis, withTransactionOverride: withTx },
    );
    detailL1.set(`detail:v7:${animeId}`, { at: Date.now(), data: { id: animeId, status: "FINISHED" } });

    await syncCatalogNeonToTurso({
      allowExecutionForTest: true,
      clientOverride: tursoClient,
      neonSql: sql,
      redisClient: redis,
      cacheInvalidationRedisOverride: redis,
      envOverride: {
        HIKARI_CATALOG_READ_SOURCE: "neon",
        TURSO_CATALOG_SYNC_ENABLED: "true",
      },
    });
    assert.equal(
      detailL1.has(`detail:v7:${animeId}`),
      true,
      "Quando readSource=neon, etapa Turso não deve evictar L1 do Neon",
    );

    // Caso B: readSource=turso -> etapa Turso DEVE limpar L1 compartilhada
    await executeAdminUpsertCatalogAnime(
      { id: animeId, title: "Correção 3 Anime v2", status: "CANCELLED" },
      { redisOverride: redis, withTransactionOverride: withTx },
    );
    detailL1.set(`detail:v7:${animeId}`, { at: Date.now(), data: { id: animeId, status: "RELEASING" } });

    await syncCatalogNeonToTurso({
      allowExecutionForTest: true,
      clientOverride: tursoClient,
      neonSql: sql,
      redisClient: redis,
      cacheInvalidationRedisOverride: redis,
      envOverride: {
        HIKARI_CATALOG_READ_SOURCE: "turso",
        TURSO_CATALOG_SYNC_ENABLED: "true",
      },
    });
    assert.equal(
      detailL1.has(`detail:v7:${animeId}`),
      false,
      "Quando readSource=turso, etapa Turso deve limpar L1 compartilhada",
    );
  });

  it("6. Endpoint /api/admin/catalog-anime com HIKARI_CATALOG_READ_SOURCE=turso e sync desabilitada NÃO reporta Turso sincronizado", async () => {
    const { sql, withTx } = await createMemoryNeonPg();
    const tursoClient = createMemoryTursoClient();
    const { redis, store } = createCorrecao3RedisMock();
    const animeId = "c3-anime-flag-mismatch";

    await seedReleasingAnimeInNeon(sql, animeId);
    await syncCatalogNeonToTurso({
      allowExecutionForTest: true,
      clientOverride: tursoClient,
      neonSql: sql,
      redisClient: redis,
      cacheInvalidationRedisOverride: redis,
    });

    const tursoDetailKey = resolveCatalogScopedRedisKey(
      `${DETAIL_REDIS_KEY_PREFIX}${animeId}`,
      "turso",
    );
    store.set(tursoDetailKey, '{"status":"RELEASING"}');

    const req = new Request("https://hikarianimes.test/api/admin/catalog-anime", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: animeId,
        title: "Correção 3 Anime",
        status: "FINISHED",
      }),
    });

    const response = await handlePostCatalogAnime(
      { request: req },
      {
        assertSameSite: () => {},
        requireAdmin: async () => "admin-c3",
        withTransactionOverride: withTx,
        redisOverride: redis,
        envOverride: {
          HIKARI_CATALOG_READ_SOURCE: "turso",
          TURSO_CATALOG_SYNC_ENABLED: "false",
        },
      },
    );

    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      ok: boolean;
      neonCommitted: boolean;
      tursoSync: {
        neonCommitted: boolean;
        readSource: string;
        syncEnabled: boolean;
        triggered: boolean;
        mode: string;
        synced: boolean;
        tursoSynced: boolean;
        confirmed: boolean;
        staleReadRisk: boolean;
        reason?: string;
      };
    };

    assert.equal(body.ok, true);
    assert.equal(body.neonCommitted, true);
    assert.equal(body.tursoSync.readSource, "turso");
    assert.equal(body.tursoSync.syncEnabled, false);
    assert.equal(body.tursoSync.triggered, false);
    assert.equal(body.tursoSync.mode, "disabled");
    assert.equal(body.tursoSync.synced, false);
    assert.equal(body.tursoSync.tursoSynced, false);
    assert.equal(body.tursoSync.confirmed, false);
    assert.equal(body.tursoSync.staleReadRisk, true);
    assert.equal(body.tursoSync.reason, "sync_disabled");

    // Turso continua RELEASING e cache Turso não foi apagado antes da sincronização
    assert.equal(store.get(tursoDetailKey), '{"status":"RELEASING"}');
    const tursoRows = await loadTursoCatalogIndexRows({
      clientOverride: tursoClient,
      bypassReadinessCheck: true,
    });
    assert.equal(tursoRows.find((r) => r.id === animeId)?.status, "RELEASING");

    // Também validar retorno direto de triggerReliableTursoCatalogSync
    const directTrigger = await triggerReliableTursoCatalogSync({
      trigger: "direct_disabled_check",
      animeIds: [animeId],
      syncOptions: {
        redisClient: redis,
        envOverride: {
          HIKARI_CATALOG_READ_SOURCE: "turso",
          TURSO_CATALOG_SYNC_ENABLED: "false",
        },
      },
    });
    assert.equal(directTrigger.mode, "disabled");
    assert.equal(directTrigger.synced, false);
    assert.equal(directTrigger.tursoSynced, false);
    assert.equal(directTrigger.confirmed, false);
    assert.equal(directTrigger.staleReadRisk, true);
  });

  it("7. waitUntil assíncrono não declara sincronização concluída no agendamento; só confirma após conclusão real da promise", async () => {
    const { sql, withTx } = await createMemoryNeonPg();
    const tursoClient = createMemoryTursoClient();
    const { redis, store } = createCorrecao3RedisMock();
    const animeId = "c3-anime-waituntil";

    await seedReleasingAnimeInNeon(sql, animeId);
    await syncCatalogNeonToTurso({
      allowExecutionForTest: true,
      clientOverride: tursoClient,
      neonSql: sql,
      redisClient: redis,
      cacheInvalidationRedisOverride: redis,
    });

    const tursoDetailKey = resolveCatalogScopedRedisKey(
      `${DETAIL_REDIS_KEY_PREFIX}${animeId}`,
      "turso",
    );
    store.set(tursoDetailKey, '{"status":"RELEASING"}');

    await executeAdminUpsertCatalogAnime(
      { id: animeId, title: "Correção 3 Anime", status: "FINISHED" },
      { redisOverride: redis, withTransactionOverride: withTx },
    );

    const scheduledTasks: Array<Promise<unknown>> = [];
    const waitUntilResult = await triggerReliableTursoCatalogSync({
      trigger: "test_wait_until",
      animeIds: [animeId],
      waitUntil: (p) => {
        scheduledTasks.push(p);
      },
      syncOptions: {
        allowExecutionForTest: true,
        clientOverride: tursoClient,
        neonSql: sql,
        redisClient: redis,
        cacheInvalidationRedisOverride: redis,
        envOverride: {
          HIKARI_CATALOG_READ_SOURCE: "turso",
          TURSO_CATALOG_SYNC_ENABLED: "true",
        },
      },
    });

    assert.equal(waitUntilResult.mode, "waitUntil");
    assert.equal(waitUntilResult.triggered, true);
    assert.equal(waitUntilResult.synced, false);
    assert.equal(waitUntilResult.tursoSynced, false);
    assert.equal(waitUntilResult.confirmed, false);
    assert.equal(waitUntilResult.recoveryPending, true);
    assert.equal(waitUntilResult.staleReadRisk, true);
    assert.equal(scheduledTasks.length, 1);

    // Marcador de execução em voo existe antes da promise finalizar
    const inFlightMarker = await readTursoSyncPendingRecovery(redis);
    assert.ok(inFlightMarker);

    const settledSync = await waitUntilResult.pendingPromise;
    await Promise.all(scheduledTasks);

    assert.equal(settledSync?.ok, true);
    assert.equal(settledSync?.cacheInvalidation?.ok, true);
    assert.equal(store.has(tursoDetailKey), false);
    assert.equal(await readTursoSyncPendingRecovery(redis), null);

    const tursoRows = await loadTursoCatalogIndexRows({
      clientOverride: tursoClient,
      bypassReadinessCheck: true,
    });
    assert.equal(tursoRows.find((r) => r.id === animeId)?.status, "FINISHED");
  });

  it("8. Sincronizações concorrentes no mesmo milissegundo não duplicam operações e preservam atualização mais nova para recuperação", async () => {
    const { sql, withTx } = await createMemoryNeonPg();
    const tursoClient = createMemoryTursoClient();
    const { redis } = createCorrecao3RedisMock();
    const animeId = "c3-anime-concurrent";

    await seedReleasingAnimeInNeon(sql, animeId, "2026-06-01T10:00:00.000Z");
    await syncCatalogNeonToTurso({
      allowExecutionForTest: true,
      clientOverride: tursoClient,
      neonSql: sql,
      redisClient: redis,
      cacheInvalidationRedisOverride: redis,
    });

    // Save 1 no Neon (status = HIATUS)
    await executeAdminUpsertCatalogAnime(
      { id: animeId, title: "Correção 3 V1", status: "HIATUS" },
      { redisOverride: redis, withTransactionOverride: withTx },
    );

    let batchWriteCount = 0;
    let releaseBatchWrite!: () => void;
    let signalBatchEntered!: () => void;
    const batchEntered = new Promise<void>((resolve) => {
      signalBatchEntered = resolve;
    });
    const batchGate = new Promise<void>((resolve) => {
      releaseBatchWrite = resolve;
    });

    const controlledTursoClient = new Proxy(tursoClient, {
      get(target, prop) {
        if (prop === "batch") {
          return async (stmts: Array<{ sql?: string }>) => {
            const hasAnimeWrite = stmts.some(
              (s) => typeof s.sql === "string" && s.sql.includes('INSERT INTO "catalog_anime"'),
            );
            if (hasAnimeWrite) {
              batchWriteCount += 1;
              if (batchWriteCount === 1) {
                signalBatchEntered();
                await batchGate;
              }
            }
            return target.batch(stmts as never);
          };
        }
        const val = Reflect.get(target, prop);
        return typeof val === "function" ? val.bind(target) : val;
      },
    }) as Client;

    const fixedTimestampMs = Date.parse("2026-06-10T12:00:00.000Z");
    const realNow = () => fixedTimestampMs;

    // Disparo 1 entra em execução e segura o lock distribuído
    const p1 = triggerReliableTursoCatalogSync({
      trigger: "concurrent_v1",
      animeIds: [animeId],
      syncOptions: {
        allowExecutionForTest: true,
        clientOverride: controlledTursoClient,
        neonSql: sql,
        redisClient: redis,
        cacheInvalidationRedisOverride: redis,
        reconcileUpdates: false,
        reconcileDeletes: false,
        now: realNow,
      },
    });

    await batchEntered;

    // Enquanto p1 executa, Admin salva FINISHED no mesmo milissegundo e dispara p2
    await executeAdminUpsertCatalogAnime(
      { id: animeId, title: "Correção 3 V2", status: "FINISHED" },
      { redisOverride: redis, withTransactionOverride: withTx },
    );

    // Simular timestamp idêntico ao milissegundo para testar proteção seq/markerId
    const p2 = await triggerReliableTursoCatalogSync({
      trigger: "concurrent_v2",
      animeIds: [animeId],
      syncOptions: {
        allowExecutionForTest: true,
        clientOverride: controlledTursoClient,
        neonSql: sql,
        redisClient: redis,
        cacheInvalidationRedisOverride: redis,
        now: realNow,
      },
    });
    assert.equal(p2.synced, false);
    assert.equal(p2.result?.blocked, true);
    assert.equal(p2.result?.reason, "lock_already_held");
    assert.equal(p2.recoveryPending, true);

    // Libera p1; não pode haver duplicação de escrita e marcador de p2 deve sobreviver
    releaseBatchWrite();
    const res1 = await p1;
    assert.equal(res1.synced, true);
    assert.equal(batchWriteCount, 1, "Execução concorrente não pode duplicar batch write");

    const survivingMarker = await readTursoSyncPendingRecovery(redis);
    assert.ok(
      survivingMarker,
      "Marcador da mutação concorrente p2 deve ser preservado mesmo com timestamp idêntico",
    );

    // Recuperação aplica a versão FINISHED final
    const recovered = await runTursoCatalogRecoverySync({
      syncOptions: {
        allowExecutionForTest: true,
        clientOverride: tursoClient,
        neonSql: sql,
        redisClient: redis,
        cacheInvalidationRedisOverride: redis,
      },
    });
    assert.equal(recovered.ok, true);
    assert.equal(await readTursoSyncPendingRecovery(redis), null);

    const finalRows = await loadTursoCatalogIndexRows({
      clientOverride: tursoClient,
      bypassReadinessCheck: true,
    });
    assert.equal(finalRows.find((r) => r.id === animeId)?.status, "FINISHED");
  });

  it("9. Bounded timeout (sync_bounded_timeout) não produz falso synced=true e limpa marcador se concluir logo após timeout", async () => {
    const { redis } = createCorrecao3RedisMock();
    let resolveSlowSync!: (res: TursoSyncRunResult) => void;
    const slowSyncPromise = new Promise<TursoSyncRunResult>((resolve) => {
      resolveSlowSync = resolve;
    });

    const timeoutRes = await triggerReliableTursoCatalogSync({
      trigger: "test_timeout",
      animeIds: ["anime-timeout"],
      noWaitUntilTimeoutMs: 50,
      runSync: async () => slowSyncPromise,
      syncOptions: {
        redisClient: redis,
        envOverride: {
          HIKARI_CATALOG_READ_SOURCE: "turso",
          TURSO_CATALOG_SYNC_ENABLED: "true",
        },
      },
    });

    assert.equal(timeoutRes.mode, "timeout_recovery");
    assert.equal(timeoutRes.synced, false);
    assert.equal(timeoutRes.tursoSynced, false);
    assert.equal(timeoutRes.confirmed, false);
    assert.equal(timeoutRes.staleReadRisk, true);
    assert.equal(timeoutRes.recoveryPending, true);
    assert.equal(timeoutRes.reason, "sync_bounded_timeout");

    const markerAfterTimeout = await readTursoSyncPendingRecovery(redis);
    assert.equal(markerAfterTimeout?.reason, "sync_bounded_timeout");

    // Agora o sync lento conclui com sucesso — o marcador deste timeout deve ser limpo sem sobrar órfão
    resolveSlowSync({
      ok: true,
      blocked: false,
      lockAcquired: true,
      lockRenewals: 0,
      lockLost: false,
      batchesProcessed: 1,
      inserted: 0,
      updated: 1,
      deleted: 0,
      skipped: 0,
      failed: 0,
      changedAnimeIds: ["anime-timeout"],
      cacheInvalidation: {
        ok: true,
        sourceScope: "turso",
        animeIdsInvalidated: ["anime-timeout"],
        failedDomains: [],
        errors: [],
      },
      entities: {
        catalog_anime: { entity: "catalog_anime", status: "completed", batchesProcessed: 1, inserted: 0, updated: 1, deleted: 0, skipped: 0, failed: 0, cursorTs: null, cursorId: null },
        catalog_season: { entity: "catalog_season", status: "completed", batchesProcessed: 0, inserted: 0, updated: 0, deleted: 0, skipped: 0, failed: 0, cursorTs: null, cursorId: null },
        catalog_episode: { entity: "catalog_episode", status: "completed", batchesProcessed: 0, inserted: 0, updated: 0, deleted: 0, skipped: 0, failed: 0, cursorTs: null, cursorId: null },
        episode_sources: { entity: "episode_sources", status: "completed", batchesProcessed: 0, inserted: 0, updated: 0, deleted: 0, skipped: 0, failed: 0, cursorTs: null, cursorId: null },
        catalog_anime_id_alias: { entity: "catalog_anime_id_alias", status: "completed", batchesProcessed: 0, inserted: 0, updated: 0, deleted: 0, skipped: 0, failed: 0, cursorTs: null, cursorId: null },
        anime_alias: { entity: "anime_alias", status: "completed", batchesProcessed: 0, inserted: 0, updated: 0, deleted: 0, skipped: 0, failed: 0, cursorTs: null, cursorId: null },
      },
      errors: [],
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
    });

    await timeoutRes.pendingPromise;
    assert.equal(
      await readTursoSyncPendingRecovery(redis),
      null,
      "Marcador de timeout deve ser limpo quando a execução em voo conclui com sucesso sem novas mutações",
    );

    // Subteste B: erro de exceção inesperada também nunca reporta synced=true
    const exceptionRes = await triggerReliableTursoCatalogSync({
      trigger: "test_exception",
      animeIds: ["anime-exc"],
      runSync: async () => {
        throw new Error("Simulated unexpected error");
      },
      syncOptions: {
        redisClient: redis,
        envOverride: {
          HIKARI_CATALOG_READ_SOURCE: "turso",
          TURSO_CATALOG_SYNC_ENABLED: "true",
        },
      },
    });
    assert.equal(exceptionRes.mode, "awaited");
    assert.equal(exceptionRes.synced, false);
    assert.equal(exceptionRes.tursoSynced, false);
    assert.equal(exceptionRes.confirmed, false);
    assert.equal(exceptionRes.recoveryPending, true);
    assert.equal(exceptionRes.staleReadRisk, true);
    const excMarker = await readTursoSyncPendingRecovery(redis);
    assert.equal(excMarker?.reason, "unexpected_exception");
  });
});

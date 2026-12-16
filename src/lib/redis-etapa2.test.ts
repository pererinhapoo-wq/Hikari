import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { Sql } from "@/lib/db";
import { getTypingViewForViewer } from "@/lib/comment-typing.server";
import {
  acquireAdultCacheLock,
  acquireConventionalCacheLock,
  acquireEpisodeResolutionLock,
  acquireHomeCacheLock,
  acquireHomeTrendingCommentSignalsLock,
  acquirePublicVisibilityLock,
  acquireSitemapLock,
  buildCommentsRoomVersionKey,
  buildPublicCommentsListRedisKey,
  buildPublicCommentUpdatesRedisKey,
  bumpRedisRoomVersion,
  getRedisCatalogIndexWithFence,
  getRedisPublicCommentsListWithFence,
  getRedisPublicCommentUpdatesWithFence,
  getRedisRoomLatestTs,
  getRedisRoomSyncState,
  getRedisTypingStatus,
  releaseAdultCacheLock,
  releaseConventionalCacheLock,
  releaseEpisodeResolutionLock,
  releaseHomeCacheLock,
  releaseHomeTrendingCommentSignalsLock,
  releasePublicVisibilityLock,
  releaseSitemapLock,
  resetCommentsPublicRedisCooldown,
  resetConventionalRedisCooldown,
  resetRedisClientInstancesForTests,
  setRedisCacheSyncedAt,
  setRedisPublicCommentsListWithFence,
  setRedisPublicCommentUpdatesWithFence,
  setRedisTypingStatus,
  type PublicCommentsListCacheKeyParams,
  type PublicCommentsListPayload,
  type PublicCommentUpdatesCacheKeyParams,
  type PublicCommentUpdatesPayload,
} from "@/lib/redis";
import {
  getSupabaseMirrorDiagnostics,
  mirrorCalendarToSupabase,
  releaseRedisLockAtomically,
} from "@/lib/supabase-sync.server";
import {
  checkTursoCheckRateLimit,
  resetTursoCheckRateLimitForTests,
} from "@/lib/turso-check-temp.server";

const ENV_KEYS = [
  "UPSTASH_REDIS_REST_URL",
  "UPSTASH_REDIS_REST_TOKEN",
  "UPSTASH_REDIS_REST_URL_PUBLIC_2",
  "UPSTASH_REDIS_REST_TOKEN_PUBLIC_2",
  "UPSTASH_REDIS_REST_URL_INTERNAL",
  "UPSTASH_REDIS_REST_TOKEN_INTERNAL",
  "DATABASE_URL",
  "SUPABASE_DB_URL",
  "NODE_ENV",
] as const;

const PUBLIC_URL = "https://public-etapa2.upstash.test";
const PUBLIC_TOKEN = "pub_etapa2_secret_token_abc";
const PUBLIC_2_URL = "https://public2-etapa2.upstash.test";
const PUBLIC_2_TOKEN = "pub2_etapa2_token_xyz";
const INTERNAL_URL = "https://internal-etapa2.upstash.test";
const INTERNAL_TOKEN = "int_etapa2_secret_token_xyz";

async function withTempEnv<T>(
  overrides: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>,
  fn: () => Promise<T> | T,
): Promise<T> {
  const snapshot: Record<string, string | undefined> = {};
  for (const key of ENV_KEYS) {
    snapshot[key] = process.env[key];
  }
  const mergedOverrides: Record<string, string | undefined> = {
    UPSTASH_REDIS_REST_URL_PUBLIC_2: PUBLIC_2_URL,
    UPSTASH_REDIS_REST_TOKEN_PUBLIC_2: PUBLIC_2_TOKEN,
    ...overrides,
  };
  for (const [key, value] of Object.entries(mergedOverrides)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  try {
    return await fn();
  } finally {
    for (const key of ENV_KEYS) {
      const prev = snapshot[key];
      if (prev === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = prev;
      }
    }
  }
}

class FakeUpstashInstance {
  kv = new Map<string, string>();
  ttl = new Map<string, number>();
  zsets = new Map<string, Map<string, number>>();
  calls: Array<{ cmd: string; args: unknown[]; url: string; auth: string | null }> = [];

  execCommand(rawCmd: unknown[], url: string, auth: string | null): unknown {
    const cmd = String(rawCmd[0] ?? "").toUpperCase();
    const args = rawCmd.slice(1);
    this.calls.push({ cmd, args, url, auth });

    switch (cmd) {
      case "PING":
        return "PONG";
      case "GET": {
        const key = String(args[0] ?? "");
        return this.kv.get(key) ?? null;
      }
      case "SET": {
        const key = String(args[0] ?? "");
        const value = String(args[1] ?? "");
        const upperFlags = args.slice(2).map((a) => String(a).toUpperCase());
        const hasNx = upperFlags.includes("NX");
        if (hasNx && this.kv.has(key)) {
          return null;
        }
        const exIdx = upperFlags.indexOf("EX");
        if (exIdx >= 0 && args[2 + exIdx + 1] !== undefined) {
          this.ttl.set(key, Number(args[2 + exIdx + 1]) || 0);
        }
        this.kv.set(key, value);
        return "OK";
      }
      case "INCR": {
        const key = String(args[0] ?? "");
        const next = (Number(this.kv.get(key) ?? "0") || 0) + 1;
        this.kv.set(key, String(next));
        return next;
      }
      case "EXPIRE": {
        const key = String(args[0] ?? "");
        const sec = Number(args[1] ?? 0);
        if (!this.kv.has(key) && !this.zsets.has(key)) return 0;
        this.ttl.set(key, sec);
        return 1;
      }
      case "TTL": {
        const key = String(args[0] ?? "");
        return this.ttl.get(key) ?? -1;
      }
      case "DEL": {
        let count = 0;
        for (const k of args) {
          const key = String(k);
          const delKv = this.kv.delete(key);
          const delZs = this.zsets.delete(key);
          this.ttl.delete(key);
          if (delKv || delZs) count += 1;
        }
        return count;
      }
      case "ZADD": {
        const key = String(args[0] ?? "");
        let zset = this.zsets.get(key);
        if (!zset) {
          zset = new Map<string, number>();
          this.zsets.set(key, zset);
        }
        let added = 0;
        for (let i = 1; i + 1 < args.length; i += 2) {
          const score = Number(args[i]);
          const member = String(args[i + 1]);
          if (!zset.has(member)) added += 1;
          zset.set(member, score);
        }
        return added;
      }
      case "ZREM": {
        const key = String(args[0] ?? "");
        const zset = this.zsets.get(key);
        if (!zset) return 0;
        let removed = 0;
        for (const m of args.slice(1)) {
          if (zset.delete(String(m))) removed += 1;
        }
        return removed;
      }
      case "ZREMRANGEBYSCORE": {
        const key = String(args[0] ?? "");
        const min = Number(args[1]);
        const max = Number(args[2]);
        const zset = this.zsets.get(key);
        if (!zset) return 0;
        let removed = 0;
        for (const [member, score] of zset.entries()) {
          if (score >= min && score <= max) {
            zset.delete(member);
            removed += 1;
          }
        }
        return removed;
      }
      case "ZRANGE": {
        const key = String(args[0] ?? "");
        const withScores = args.some(
          (a) => String(a).toUpperCase() === "WITHSCORES",
        );
        const zset = this.zsets.get(key);
        if (!zset) return [];
        const sorted = Array.from(zset.entries()).sort((a, b) => a[1] - b[1]);
        if (!withScores) {
          return sorted.map(([member]) => member);
        }
        const flat: Array<string | number> = [];
        for (const [member, score] of sorted) {
          flat.push(member, String(score));
        }
        return flat;
      }
      case "EVAL": {
        const script = String(args[0] ?? "");
        const numKeys = Number(args[1] ?? 0);
        const keys = args.slice(2, 2 + numKeys).map(String);
        const scriptArgs = args.slice(2 + numKeys).map(String);

        if (script.includes('local v = redis.call("GET", KEYS[1])')) {
          const val = this.kv.get(keys[0]!);
          const out: string[] = [val !== undefined ? `:${val}` : ""];
          for (let i = 1; i < keys.length; i += 1) {
            out.push(`:${this.kv.get(keys[i]!) ?? "0"}`);
          }
          return out;
        }

        if (script.includes('return {"inserted"}')) {
          for (let i = 1; i < keys.length; i += 1) {
            const cur = this.kv.get(keys[i]!) ?? "0";
            if (cur !== String(scriptArgs[i + 1] ?? "0")) {
              return ["fenced"];
            }
          }
          this.kv.set(keys[0]!, String(scriptArgs[0] ?? ""));
          this.ttl.set(keys[0]!, Number(scriptArgs[1] ?? 60));
          return ["inserted"];
        }

        if (
          script.includes('locked and "acquired" or "busy"') ||
          script.includes('return {"acquired"') ||
          script.includes('return {"busy"')
        ) {
          const lockKey = keys[0]!;
          const acquired = !this.kv.has(lockKey);
          if (acquired) {
            this.kv.set(lockKey, String(scriptArgs[0] ?? ""));
            this.ttl.set(lockKey, Number(scriptArgs[1] ?? 15));
          }
          const out: string[] = [acquired ? "acquired" : "busy"];
          for (let i = 1; i < keys.length; i += 1) {
            out.push(`:${this.kv.get(keys[i]!) ?? "0"}`);
          }
          return out;
        }

        if (script.includes('return {"released"}') || script.includes('return {"not_owner"}')) {
          const lockKey = keys[0]!;
          if (this.kv.get(lockKey) === String(scriptArgs[0] ?? "")) {
            this.kv.delete(lockKey);
            return ["released"];
          }
          return ["not_owner"];
        }

        if (script.includes('redis.call("GET", KEYS[1]) == ARGV[1]') && script.includes("DEL")) {
          const lockKey = keys[0]!;
          if (this.kv.get(lockKey) === String(scriptArgs[0] ?? "")) {
            this.kv.delete(lockKey);
            return 1;
          }
          return 0;
        }

        if (script.includes('redis.call("SET", KEYS[1], ARGV[1], "NX", "EX"')) {
          const lockKey = keys[0]!;
          if (this.kv.has(lockKey)) return 0;
          this.kv.set(lockKey, String(scriptArgs[0] ?? ""));
          this.ttl.set(lockKey, Number(scriptArgs[1] ?? 15));
          return 1;
        }

        if (script.includes('redis.call("get", KEYS[1]) == ARGV[1]')) {
          const lockKey = keys[0]!;
          if (this.kv.get(lockKey) === String(scriptArgs[0] ?? "")) {
            this.kv.delete(lockKey);
            return 1;
          }
          return 0;
        }

        return null;
      }
      default:
        throw new Error(`Unsupported mocked Redis command: ${cmd}`);
    }
  }
}

async function withDualRedisMock<T>(
  fn: (ctx: {
    publicRedis: FakeUpstashInstance;
    internalRedis: FakeUpstashInstance;
    unexpectedUrls: string[];
  }) => Promise<T>,
): Promise<T> {
  const publicRedis = new FakeUpstashInstance();
  const internalRedis = new FakeUpstashInstance();
  const unexpectedUrls: string[] = [];

  const prevFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    const auth = headers.get("authorization");

    let target: FakeUpstashInstance | null = null;
    if (url.startsWith(PUBLIC_URL)) {
      assert.equal(auth, `Bearer ${PUBLIC_TOKEN}`);
      target = publicRedis;
    } else if (url.startsWith(PUBLIC_2_URL)) {
      assert.equal(auth, `Bearer ${PUBLIC_2_TOKEN}`);
      target = publicRedis;
    } else if (url.startsWith(INTERNAL_URL)) {
      assert.equal(auth, `Bearer ${INTERNAL_TOKEN}`);
      target = internalRedis;
    } else {
      unexpectedUrls.push(url);
      throw new Error(`Unexpected Redis endpoint called: ${url}`);
    }

    const rawBody = typeof init?.body === "string" ? init.body : "[]";
    const parsed = JSON.parse(rawBody) as unknown;

    if (url.includes("/pipeline")) {
      const cmds = Array.isArray(parsed) ? (parsed as unknown[][]) : [];
      const results = cmds.map((cmdArr) => ({
        result: target!.execCommand(cmdArr, url, auth),
      }));
      return new Response(JSON.stringify(results), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    const cmdArr = Array.isArray(parsed) ? (parsed as unknown[]) : [];
    const result = target.execCommand(cmdArr, url, auth);
    return new Response(JSON.stringify({ result }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof globalThis.fetch;

  try {
    return await fn({ publicRedis, internalRedis, unexpectedUrls });
  } finally {
    globalThis.fetch = prevFetch;
  }
}

function createNoopSqlStub(rowsMap?: {
  scheduleRows?: unknown[];
  recurrenceRows?: unknown[];
  count?: string;
}): Sql {
  const fn = (async () => []) as unknown as Sql;
  fn.query = async <T = Record<string, unknown>>(text: string): Promise<T[]> => {
    if (text.includes("COUNT(*)")) {
      return [{ count: rowsMap?.count ?? "0" }] as unknown as T[];
    }
    if (text.includes("SELECT 1")) {
      return [{ "?column?": 1 }] as unknown as T[];
    }
    if (text.includes('FROM "catalog_airing_schedule"')) {
      return (rowsMap?.scheduleRows ?? []) as unknown as T[];
    }
    if (text.includes('FROM "catalog_weekly_recurrence"')) {
      return (rowsMap?.recurrenceRows ?? []) as unknown as T[];
    }
    return [] as unknown as T[];
  };
  fn.transaction = async <T>(cb: (tx: Sql) => Promise<T>) => cb(fn);
  return fn;
}

describe("Etapa 2 — Migração de Comentários e Operações Internas para Redis INTERNAL", () => {
  beforeEach(() => {
    resetRedisClientInstancesForTests();
    resetConventionalRedisCooldown();
    resetCommentsPublicRedisCooldown();
    resetTursoCheckRateLimitForTests();
  });

  afterEach(() => {
    resetRedisClientInstancesForTests();
    resetConventionalRedisCooldown();
    resetCommentsPublicRedisCooldown();
    resetTursoCheckRateLimitForTests();
  });

  it("1. Isolamento total: comentários, typing, roomver/sync e updates public cache roteiam exclusivamente para INTERNAL", async () => {
    await withTempEnv(
      {
        UPSTASH_REDIS_REST_URL: PUBLIC_URL,
        UPSTASH_REDIS_REST_TOKEN: PUBLIC_TOKEN,
        UPSTASH_REDIS_REST_URL_INTERNAL: INTERNAL_URL,
        UPSTASH_REDIS_REST_TOKEN_INTERNAL: INTERNAL_TOKEN,
      },
      async () => {
        await withDualRedisMock(async ({ publicRedis, internalRedis }) => {
          const animeId = "anime-isol-1";
          const episodeId = "ep-1";

          const typingSet = await setRedisTypingStatus(animeId, episodeId, "user-a", true);
          assert.equal(typingSet, true);
          const typingView = await getRedisTypingStatus(animeId, episodeId, "viewer-b");
          assert.equal(typingView?.isTyping, true);
          assert.equal(typingView?.typingCount, 1);

          await bumpRedisRoomVersion(animeId, episodeId);
          // Aguarda microtask do scheduleRedisBackgroundWrite
          await new Promise((r) => setTimeout(r, 20));
          await setRedisCacheSyncedAt(animeId, episodeId, Date.now());
          await new Promise((r) => setTimeout(r, 20));

          const syncState = await getRedisRoomSyncState(animeId, episodeId);
          assert.ok(syncState.roomts && syncState.roomts > 0);
          assert.ok(syncState.cacheSyncedAt && syncState.cacheSyncedAt > 0);
          const latestTs = await getRedisRoomLatestTs(animeId, episodeId);
          assert.equal(latestTs, syncState.roomts);

          const listParams: PublicCommentsListCacheKeyParams = {
            animeId,
            episodeId,
            limit: 20,
            sortBy: "recent",
            cursor: null,
            targetCommentId: null,
          };
          const listMiss = await getRedisPublicCommentsListWithFence(listParams);
          assert.equal(listMiss.status, "miss");
          const listPayload: PublicCommentsListPayload = {
            comments: [],
            nextCursor: null,
            hasMore: false,
            totalCount: 0,
            totalRoots: 0,
            targetFound: false,
            currentUserId: null,
            isAdmin: false,
            currentUserBan: null,
            serverTime: new Date().toISOString(),
          };
          const listInserted = await setRedisPublicCommentsListWithFence(
            listParams,
            listPayload,
            listMiss.gens!,
          );
          assert.equal(listInserted, "inserted");
          const listHit = await getRedisPublicCommentsListWithFence(listParams);
          assert.equal(listHit.status, "hit");

          const updParams: PublicCommentUpdatesCacheKeyParams = {
            animeId,
            episodeId,
            since: "2026-07-01T00:00:00.000Z",
            includeComments: false,
          };
          const updMiss = await getRedisPublicCommentUpdatesWithFence(updParams);
          assert.equal(updMiss.status, "miss");
          const updPayload: PublicCommentUpdatesPayload = {
            items: [],
            serverTime: new Date().toISOString(),
          };
          const updInserted = await setRedisPublicCommentUpdatesWithFence(
            updParams,
            updPayload,
            updMiss.gens!,
          );
          assert.equal(updInserted, "inserted");

          assert.equal(publicRedis.calls.length, 0, "PUBLIC não deve receber tráfego de comentários");
          assert.ok(internalRedis.calls.length > 0, "INTERNAL deve receber todas as chamadas");
          assert.ok(internalRedis.zsets.has(`hikari:comments:typing:v1:${animeId}:${episodeId}`));
          assert.ok(internalRedis.kv.has(`hikari:comments:roomver:v1:${animeId}:${episodeId}`));
          assert.ok(internalRedis.kv.has(`hikari:comments:roomts:v1:${animeId}:${episodeId}`));
          assert.ok(internalRedis.kv.has(`hikari:comments:sync:v1:${animeId}:${episodeId}`));
          assert.ok(internalRedis.kv.has(buildPublicCommentsListRedisKey(listParams)));
          assert.ok(internalRedis.kv.has(buildPublicCommentUpdatesRedisKey(updParams)));
        });
      },
    );
  });

  it("2. Fencing e invalidação de comentários no INTERNAL rejeitam escrita obsoleta quando roomver avança", async () => {
    await withTempEnv(
      {
        UPSTASH_REDIS_REST_URL: PUBLIC_URL,
        UPSTASH_REDIS_REST_TOKEN: PUBLIC_TOKEN,
        UPSTASH_REDIS_REST_URL_INTERNAL: INTERNAL_URL,
        UPSTASH_REDIS_REST_TOKEN_INTERNAL: INTERNAL_TOKEN,
      },
      async () => {
        await withDualRedisMock(async ({ publicRedis, internalRedis }) => {
          const animeId = "anime-fence-2";
          const episodeId = "ep-7";
          const listParams: PublicCommentsListCacheKeyParams = {
            animeId,
            episodeId,
            limit: 10,
            sortBy: "oldest",
            cursor: null,
            targetCommentId: null,
          };
          const updParams: PublicCommentUpdatesCacheKeyParams = {
            animeId,
            episodeId,
            since: "2026-07-01T10:00:00.000Z",
            includeComments: false,
          };

          const initialListRead = await getRedisPublicCommentsListWithFence(listParams);
          const initialUpdRead = await getRedisPublicCommentUpdatesWithFence(updParams);
          assert.equal(initialListRead.status, "miss");
          assert.deepEqual(initialListRead.gens, ["0"]);
          assert.deepEqual(initialUpdRead.gens, ["0"]);

          // Mutação concorrente incrementa roomver no INTERNAL e invalida sync
          await setRedisCacheSyncedAt(animeId, episodeId, 1_700_000_000_000);
          await new Promise((r) => setTimeout(r, 15));
          await bumpRedisRoomVersion(animeId, episodeId);
          await new Promise((r) => setTimeout(r, 20));

          const syncAfterBump = await getRedisRoomSyncState(animeId, episodeId);
          assert.equal(syncAfterBump.cacheSyncedAt, null, "sync key deve ter sido invalidada");
          assert.equal(
            internalRedis.kv.get(buildCommentsRoomVersionKey(animeId, episodeId)),
            "1",
          );

          const stalePayload: PublicCommentsListPayload = {
            comments: [],
            nextCursor: null,
            hasMore: false,
            totalCount: 99,
            totalRoots: 99,
            targetFound: false,
            currentUserId: null,
            isAdmin: false,
            currentUserBan: null,
            serverTime: new Date().toISOString(),
          };
          const writeListResult = await setRedisPublicCommentsListWithFence(
            listParams,
            stalePayload,
            initialListRead.gens!,
          );
          assert.equal(writeListResult, "fenced");

          const writeUpdResult = await setRedisPublicCommentUpdatesWithFence(
            updParams,
            { items: [], serverTime: new Date().toISOString() },
            initialUpdRead.gens!,
          );
          assert.equal(writeUpdResult, "fenced");

          // Nova leitura obtém geração atualizada e permite inserção limpa
          const freshRead = await getRedisPublicCommentsListWithFence(listParams);
          assert.equal(freshRead.status, "miss");
          assert.deepEqual(freshRead.gens, ["1"]);
          const freshInsert = await setRedisPublicCommentsListWithFence(
            listParams,
            { ...stalePayload, totalCount: 1, totalRoots: 1 },
            freshRead.gens!,
          );
          assert.equal(freshInsert, "inserted");

          const hitAfterFresh = await getRedisPublicCommentsListWithFence(listParams);
          assert.equal(hitAfterFresh.status, "hit");
          assert.equal(hitAfterFresh.data?.totalCount, 1);
          assert.equal(publicRedis.calls.length, 0);
        });
      },
    );
  });

  it("3. Operações internas (lock supabase-mirror, diagnóstico e rate-limit turso-check) usam INTERNAL e respeitam concorrência", async () => {
    await withTempEnv(
      {
        UPSTASH_REDIS_REST_URL: PUBLIC_URL,
        UPSTASH_REDIS_REST_TOKEN: PUBLIC_TOKEN,
        UPSTASH_REDIS_REST_URL_INTERNAL: INTERNAL_URL,
        UPSTASH_REDIS_REST_TOKEN_INTERNAL: INTERNAL_TOKEN,
        DATABASE_URL: "postgres://neon.test/db",
        SUPABASE_DB_URL: "postgres://supabase.test/db",
      },
      async () => {
        await withDualRedisMock(async ({ publicRedis, internalRedis }) => {
          const neonSql = createNoopSqlStub();
          const supabaseSql = createNoopSqlStub();

          const diag = await getSupabaseMirrorDiagnostics({ neonSql, supabaseSql });
          assert.equal(diag.redisConfigured, true);
          assert.equal(diag.redisConnected, true);
          assert.equal(diag.distributedLockWorking, true);

          // Simula outra instância segurando o lock no Redis INTERNAL
          internalRedis.kv.set("hikari:lock:supabase-mirror:v1", "other-worker-token");
          const blockedMirror = await mirrorCalendarToSupabase({
            neonSql,
            supabaseSql,
            skipConfigCheck: true,
          });
          assert.equal(blockedMirror.ok, false);
          assert.ok(blockedMirror.errors[0]?.includes("lock distribuído ativo"));

          // Token errado não libera lock (Lua atômico)
          const wrongRelease = await releaseRedisLockAtomically(
            {
              eval: (script: string, keys: string[], args: unknown[]) =>
                Promise.resolve(
                  internalRedis.execCommand(
                    ["EVAL", script, keys.length, ...keys, ...args],
                    INTERNAL_URL,
                    `Bearer ${INTERNAL_TOKEN}`,
                  ),
                ),
            },
            "hikari:lock:supabase-mirror:v1",
            "wrong-token",
          );
          assert.equal(wrongRelease.released, false);
          assert.equal(wrongRelease.reason, "not_owner_or_missing");

          // Token dono libera lock e sincronização prossegue usando INTERNAL
          internalRedis.kv.delete("hikari:lock:supabase-mirror:v1");
          const okMirror = await mirrorCalendarToSupabase({
            neonSql,
            supabaseSql,
            skipConfigCheck: true,
          });
          assert.equal(okMirror.ok, true);
          assert.equal(
            internalRedis.kv.has("hikari:lock:supabase-mirror:v1"),
            false,
            "Lock de supabase-mirror deve ser liberado após execução",
          );

          // Rate limit distribuído de turso-check usa INTERNAL e bloqueia entre instâncias em memória
          const now = Date.now();
          const rl1 = await checkTursoCheckRateLimit("admin-1", now);
          assert.equal(rl1.allowed, true);
          assert.ok(internalRedis.kv.has("hikari:tmp:turso-check:cd:admin-1"));
          assert.equal(internalRedis.kv.get("hikari:tmp:turso-check:win:admin-1"), "1");

          resetTursoCheckRateLimitForTests();
          const rl2 = await checkTursoCheckRateLimit("admin-1", now + 500);
          assert.equal(rl2.allowed, false);
          assert.ok(rl2.retryAfterSeconds >= 1);

          assert.equal(publicRedis.calls.length, 0, "PUBLIC nunca deve ser tocado por locks/ops internos");
        });
      },
    );
  });

  it("4. Caches públicos e locks de regeneração pública permanecem exclusivamente no PUBLIC", async () => {
    await withTempEnv(
      {
        UPSTASH_REDIS_REST_URL: PUBLIC_URL,
        UPSTASH_REDIS_REST_TOKEN: PUBLIC_TOKEN,
        UPSTASH_REDIS_REST_URL_INTERNAL: INTERNAL_URL,
        UPSTASH_REDIS_REST_TOKEN_INTERNAL: INTERNAL_TOKEN,
      },
      async () => {
        await withDualRedisMock(async ({ publicRedis, internalRedis }) => {
          const catRead = await getRedisCatalogIndexWithFence();
          assert.equal(catRead.status, "miss");

          const visLock = await acquirePublicVisibilityLock("tok-vis");
          assert.equal(visLock.acquired, true);
          assert.equal(await releasePublicVisibilityLock("tok-vis"), "released");

          const sitemapLock = await acquireSitemapLock("tok-site");
          assert.equal(sitemapLock.acquired, true);
          assert.equal(await releaseSitemapLock("tok-site"), "released");

          const convLock = await acquireConventionalCacheLock(
            "hikari:cache:lock:v1:custom-pub",
            "hikari:cache:gen:v1:custom-pub",
            "tok-conv",
            15,
          );
          assert.equal(convLock.acquired, true);
          assert.equal(
            await releaseConventionalCacheLock("hikari:cache:lock:v1:custom-pub", "tok-conv"),
            "released",
          );

          const trendLock = await acquireHomeTrendingCommentSignalsLock("tok-trend", 15);
          assert.equal(trendLock.acquired, true);
          assert.equal(await releaseHomeTrendingCommentSignalsLock("tok-trend"), "released");

          const homeLock = await acquireHomeCacheLock("hikari:cache:lock:v1:home:test", "tok-home", 15);
          assert.equal(homeLock, true);
          assert.equal(await releaseHomeCacheLock("hikari:cache:lock:v1:home:test", "tok-home"), true);

          const adultLock = await acquireAdultCacheLock(
            "hikari:adult:lock:v1:adult-scope",
            "hikari:adult:gen:v1",
            "tok-adult",
            15,
          );
          assert.equal(adultLock.acquired, true);
          assert.equal(
            await releaseAdultCacheLock("hikari:adult:lock:v1:adult-scope", "tok-adult"),
            "released",
          );

          const epLock = await acquireEpisodeResolutionLock("ep-1", "tok-ep");
          assert.equal(epLock.acquired, true);
          await releaseEpisodeResolutionLock("ep-1", "tok-ep");

          assert.equal(internalRedis.calls.length, 0, "INTERNAL não deve receber locks/caches públicos");
          assert.ok(publicRedis.calls.length > 0, "PUBLIC deve processar todos os locks/caches públicos");
        });
      },
    );
  });

  it("5. Ausência do INTERNAL não faz fallback silencioso para PUBLIC e retorna diagnóstico seguro", async () => {
    const origWarn = console.warn;
    const warnings: string[] = [];
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };

    try {
      await withTempEnv(
        {
          UPSTASH_REDIS_REST_URL: PUBLIC_URL,
          UPSTASH_REDIS_REST_TOKEN: PUBLIC_TOKEN,
          UPSTASH_REDIS_REST_URL_INTERNAL: undefined,
          UPSTASH_REDIS_REST_TOKEN_INTERNAL: undefined,
          DATABASE_URL: "postgres://neon.test/db",
          SUPABASE_DB_URL: "postgres://supabase.test/db",
        },
        async () => {
          await withDualRedisMock(async ({ publicRedis }) => {
            const typingSet = await setRedisTypingStatus("anime-x", "ep-1", "u-1", true);
            assert.equal(typingSet, false);
            const typingGet = await getRedisTypingStatus("anime-x", "ep-1", "u-2");
            assert.equal(typingGet, null);

            // comment-typing.server deve degradar para COMMENTS DB sem tocar no PUBLIC
            let dbQueried = false;
            const commentsDbStub = {
              query: async () => {
                dbQueried = true;
                return [];
              },
            } as unknown as Sql;
            const fallbackTyping = await getTypingViewForViewer(commentsDbStub, {
              animeId: "anime-x",
              episodeId: "ep-1",
              viewerUserId: "u-2",
            });
            assert.equal(dbQueried, true);
            assert.equal(fallbackTyping.isTyping, false);

            await bumpRedisRoomVersion("anime-x", "ep-1");
            await setRedisCacheSyncedAt("anime-x", "ep-1", Date.now());
            const syncState = await getRedisRoomSyncState("anime-x", "ep-1");
            assert.deepEqual(syncState, { roomts: null, cacheSyncedAt: null });

            const listRead = await getRedisPublicCommentsListWithFence({
              animeId: "anime-x",
              episodeId: "ep-1",
              limit: 20,
              sortBy: "recent",
              cursor: null,
              targetCommentId: null,
            });
            assert.equal(listRead.status, "unavailable");

            const listWrite = await setRedisPublicCommentsListWithFence(
              {
                animeId: "anime-x",
                episodeId: "ep-1",
                limit: 20,
                sortBy: "recent",
                cursor: null,
                targetCommentId: null,
              },
              {
                comments: [],
                nextCursor: null,
                hasMore: false,
                totalCount: 0,
                totalRoots: 0,
                targetFound: false,
                currentUserId: null,
                isAdmin: false,
                currentUserBan: null,
                serverTime: new Date().toISOString(),
              },
              ["0"],
            );
            assert.equal(listWrite, "unavailable");

            const updRead = await getRedisPublicCommentUpdatesWithFence({
              animeId: "anime-x",
              episodeId: "ep-1",
              since: "2026-07-01T00:00:00.000Z",
              includeComments: false,
            });
            assert.equal(updRead.status, "unavailable");

            const updWrite = await setRedisPublicCommentUpdatesWithFence(
              {
                animeId: "anime-x",
                episodeId: "ep-1",
                since: "2026-07-01T00:00:00.000Z",
                includeComments: false,
              },
              { items: [], serverTime: new Date().toISOString() },
              ["0"],
            );
            assert.equal(updWrite, "unavailable");

            const neonSql = createNoopSqlStub();
            const supabaseSql = createNoopSqlStub();
            const diag = await getSupabaseMirrorDiagnostics({ neonSql, supabaseSql });
            assert.equal(diag.redisConfigured, false);
            assert.equal(diag.redisConnected, false);
            assert.equal(diag.distributedLockWorking, false);
            const diagErrors = diag.errors.join(" | ");
            assert.ok(diagErrors.includes("UPSTASH_REDIS_REST_URL_INTERNAL"));
            assert.ok(diagErrors.includes("UPSTASH_REDIS_REST_TOKEN_INTERNAL"));
            assert.equal(diagErrors.includes(PUBLIC_TOKEN), false);
            assert.equal(diagErrors.includes(PUBLIC_URL), false);

            const rl = await checkTursoCheckRateLimit("admin-no-internal", Date.now());
            assert.equal(rl.allowed, true);

            assert.equal(
              publicRedis.calls.length,
              0,
              "Nenhuma operação INTERNAL pode fazer fallback silencioso para PUBLIC",
            );

            // PUBLIC segue operando normalmente mesmo com INTERNAL ausente
            const visLock = await acquirePublicVisibilityLock("tok-pub-ok");
            assert.equal(visLock.acquired, true);
            assert.equal(publicRedis.calls.length, 1);

            assert.ok(
              warnings.some(
                (w) =>
                  w.includes("UPSTASH_REDIS_REST_URL_INTERNAL") &&
                  !w.includes(PUBLIC_TOKEN),
              ),
            );
          });
        },
      );
    } finally {
      console.warn = origWarn;
    }
  });
});

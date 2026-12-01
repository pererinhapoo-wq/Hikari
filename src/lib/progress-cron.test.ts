import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import {
  ACK_DRAINED_PROGRESS_SCRIPT,
  DRAIN_TO_PROCESSING_SCRIPT,
  LEGACY_PROGRESS_QUEUE_KEY,
  MIGRATE_LEGACY_PROGRESS_QUEUE_SCRIPT,
  PROGRESS_DIRTY_SET_KEY,
  PROGRESS_LEASES_KEY,
  PROGRESS_LEASE_TTL_MS,
  PROGRESS_PROC_KEY_PREFIX,
  PROGRESS_QUEUE_MUTATION_RETRY_CONFIG,
  PROGRESS_QUEUE_READ_RETRY_CONFIG,
  ProgressRedisUnavailableError,
  RECORD_PROGRESS_SCRIPT,
  RECOVER_EXPIRED_LEASES_SCRIPT,
  REQUEUE_PROGRESS_BATCH_SCRIPT,
  ackDrainedProgress,
  drainProgressFromQueue,
  getProgressFromRedis,
  isRedisTimeoutError,
  recordProgressInRedis,
  recoverExpiredProgressLeases,
  requeueProgressItems,
  resetInMemoryProgressQueueForTests,
  type ProgressQueueRedisClient,
} from "@/lib/redis";
import {
  handleDrainProgressRequest,
  verifyCronSecret,
} from "@/routes/api/cron.drain-progress";
import { verifyCleanupCronSecret } from "@/routes/api/cron.cleanup-progress";
import { handleProgressPostRequest } from "@/routes/api/progress";
import { remapSimpleProgressEpisodeIds } from "@/lib/anime-identity";
import type { Sql, getSql } from "@/lib/db";

class MockProgressRedis implements ProgressQueueRedisClient {
  hashes = new Map<string, Record<string, string>>();
  sets = new Map<string, Set<string>>();
  lists = new Map<string, string[]>();
  zsets = new Map<string, Map<string, number>>();
  strings = new Map<string, string>();
  ttls = new Map<string, number>();
  expiresAt = new Map<string, number>();
  opLog: string[] = [];
  evalCount = 0;
  pipelineCount = 0;

  nowMs = 1_700_000_000_000;
  failOnScript: ((script: string, keys: string[]) => Error | null) | null = null;
  failOnPipelineHgetall = false;

  private pruneIfExpired(key: string): void {
    const exp = this.expiresAt.get(key);
    if (exp !== undefined && this.nowMs >= exp) {
      this.hashes.delete(key);
      this.sets.delete(key);
      this.lists.delete(key);
      this.zsets.delete(key);
      this.strings.delete(key);
      this.ttls.delete(key);
      this.expiresAt.delete(key);
    }
  }

  private setExpire(key: string, seconds: number): void {
    this.ttls.set(key, seconds);
    this.expiresAt.set(key, this.nowMs + seconds * 1000);
  }

  private getOrCreateSet(key: string): Set<string> {
    this.pruneIfExpired(key);
    let s = this.sets.get(key);
    if (!s) {
      s = new Set<string>();
      this.sets.set(key, s);
    }
    return s;
  }

  private getOrCreateZSet(key: string): Map<string, number> {
    this.pruneIfExpired(key);
    let z = this.zsets.get(key);
    if (!z) {
      z = new Map<string, number>();
      this.zsets.set(key, z);
    }
    return z;
  }

  async eval<TArgs extends unknown[], TData = unknown>(
    script: string,
    keys: string[],
    args: TArgs,
  ): Promise<TData> {
    this.evalCount += 1;
    if (this.failOnScript) {
      const err = this.failOnScript(script, keys);
      if (err) throw err;
    }

    const strArgs = (args ?? []).map((a) => String(a));

    if (script === RECORD_PROGRESS_SCRIPT) {
      const [rlKey, hashKey, dirtyKey] = keys;
      const [rlSec, position, duration, event, updatedAt, ttlSec, queueVal] =
        strArgs;
      this.pruneIfExpired(hashKey);
      const existingHash = this.hashes.get(hashKey);
      if (existingHash?.updated_at && updatedAt < existingHash.updated_at) {
        return 0 as TData;
      }
      this.pruneIfExpired(rlKey);
      const isPeriodic = event === "interval";
      if (isPeriodic && this.strings.has(rlKey)) {
        return 0 as TData;
      }
      this.strings.set(rlKey, "1");
      this.setExpire(rlKey, Number(rlSec));

      this.hashes.set(hashKey, {
        position,
        duration,
        event,
        updated_at: updatedAt,
      });
      this.setExpire(hashKey, Number(ttlSec));

      const dirty = this.getOrCreateSet(dirtyKey);
      dirty.add(queueVal);
      this.opLog.push(`RECORD:${queueVal}`);
      return 1 as TData;
    }

    if (script === MIGRATE_LEGACY_PROGRESS_QUEUE_SCRIPT) {
      const [legacyKey, dirtyKey] = keys;
      const limit = Number(strArgs[0]) || 500;
      this.pruneIfExpired(legacyKey);
      const list = this.lists.get(legacyKey) ?? [];
      if (list.length === 0) return 0 as TData;
      const slice = list.slice(0, limit);
      const dirty = this.getOrCreateSet(dirtyKey);
      for (const item of slice) {
        if (item) dirty.add(item);
      }
      const rest = list.slice(slice.length);
      if (rest.length === 0) {
        this.lists.delete(legacyKey);
      } else {
        this.lists.set(legacyKey, rest);
      }
      return slice.length as TData;
    }

    if (script === DRAIN_TO_PROCESSING_SCRIPT) {
      const [dirtyKey, procKey, leasesKey] = keys;
      const limit = Number(strArgs[0]) || 500;
      const batchId = strArgs[1];
      const leaseExpiresAt = Number(strArgs[2]);
      if (!batchId || !Number.isFinite(leaseExpiresAt)) {
        throw new Error("INVALID_DRAIN_ARGS");
      }

      const dirty = this.getOrCreateSet(dirtyKey);
      const members = Array.from(dirty).slice(0, limit);
      if (members.length === 0) {
        return [] as TData;
      }

      const out: string[] = [];
      const procList = this.lists.get(procKey) ?? [];
      for (const m of members) {
        dirty.delete(m);
        if (m) {
          procList.push(m);
          out.push(m);
        }
      }
      if (out.length > 0) {
        this.lists.set(procKey, procList);
        const leases = this.getOrCreateZSet(leasesKey);
        leases.set(batchId, leaseExpiresAt);
        this.opLog.push(`DRAIN:${batchId}:${out.length}`);
      }
      return out as TData;
    }

    if (script === RECOVER_EXPIRED_LEASES_SCRIPT) {
      const [leasesKey, dirtyKey] = keys;
      const now = Number(strArgs[0]);
      const procPrefix = strArgs[1];
      if (!Number.isFinite(now) || !procPrefix) {
        throw new Error("INVALID_RECOVERY_ARGS");
      }

      const leases = this.getOrCreateZSet(leasesKey);
      const expiredBatchIds: string[] = [];
      for (const [batchId, score] of leases.entries()) {
        if (score <= now) {
          expiredBatchIds.push(batchId);
        }
      }
      if (expiredBatchIds.length === 0) {
        return [] as TData;
      }

      const results: string[] = [];
      const dirty = this.getOrCreateSet(dirtyKey);

      for (const batchId of expiredBatchIds) {
        const procKey = `${procPrefix}${batchId}`;
        this.pruneIfExpired(procKey);
        const existed = this.lists.has(procKey);
        const items = existed ? [...(this.lists.get(procKey) ?? [])] : [];
        const validItems = items.filter((m) => typeof m === "string" && m !== "");

        if (validItems.length > 0) {
          for (const item of validItems) {
            dirty.add(item);
          }
          this.opLog.push(`RECOVER_SADD:${batchId}:${validItems.length}`);
        }

        let status = "recovered";
        if (!existed) {
          status = "missing_list";
        } else if (validItems.length === 0) {
          status = "empty_list";
        }

        if (existed) {
          this.lists.delete(procKey);
          this.opLog.push(`RECOVER_DEL:${batchId}`);
        }
        leases.delete(batchId);
        this.opLog.push(`RECOVER_ZREM:${batchId}`);

        results.push(batchId, status, String(validItems.length));
      }

      return results as TData;
    }

    if (script === ACK_DRAINED_PROGRESS_SCRIPT) {
      const [leasesKey, procKey] = keys;
      const batchId = strArgs[0];
      const now = Number(strArgs[1]);
      if (!batchId || !Number.isFinite(now)) {
        throw new Error("INVALID_ACK_ARGS");
      }

      const leases = this.getOrCreateZSet(leasesKey);
      const score = leases.get(batchId);
      if (score === undefined) {
        this.opLog.push(`ACK_REJECT_MISSING:${batchId}`);
        return ["rejected", "missing_lease"] as TData;
      }
      if (score <= now) {
        this.opLog.push(`ACK_REJECT_EXPIRED:${batchId}`);
        return ["rejected", "expired_lease"] as TData;
      }

      this.pruneIfExpired(procKey);
      const deletedList = this.lists.delete(procKey) ? 1 : 0;
      const removedLease = leases.delete(batchId) ? 1 : 0;
      this.opLog.push(`ACK_OK:${batchId}`);
      return ["acked", String(deletedList), String(removedLease)] as TData;
    }

    if (script === REQUEUE_PROGRESS_BATCH_SCRIPT) {
      const [leasesKey, procKey, dirtyKey] = keys;
      const [batchId, ...extraItems] = strArgs;
      if (!batchId) {
        return ["rejected", "invalid_batch"] as TData;
      }
      const leases = this.getOrCreateZSet(leasesKey);
      if (!leases.has(batchId)) {
        this.opLog.push(`REQUEUE_REJECT_MISSING:${batchId}`);
        return ["rejected", "missing_lease"] as TData;
      }

      const procItems = this.lists.get(procKey) ?? [];
      const merged = Array.from(
        new Set([...procItems, ...extraItems].filter(Boolean)),
      );
      const dirty = this.getOrCreateSet(dirtyKey);
      for (const item of merged) {
        dirty.add(item);
      }
      this.opLog.push(`REQUEUE_SADD:${batchId}:${merged.length}`);
      this.lists.delete(procKey);
      leases.delete(batchId);
      this.opLog.push(`REQUEUE_CLEANUP:${batchId}`);
      return ["requeued", String(merged.length)] as TData;
    }

    throw new Error(`Script não suportado no MockProgressRedis: ${script.slice(0, 60)}`);
  }

  async hgetall<TData extends Record<string, unknown>>(
    key: string,
  ): Promise<TData | null> {
    this.pruneIfExpired(key);
    const val = this.hashes.get(key);
    return (val ? { ...val } : null) as TData | null;
  }

  pipeline() {
    this.pipelineCount += 1;
    const ops: Array<() => unknown> = [];

    const pipe = {
      hgetall: (key: string) => {
        ops.push(() => {
          if (this.failOnPipelineHgetall) {
            throw new Error("Simulated Redis pipeline hgetall failure");
          }
          this.pruneIfExpired(key);
          const val = this.hashes.get(key);
          return val ? { ...val } : null;
        });
        return pipe;
      },
      sadd: (key: string, ...members: string[]) => {
        ops.push(() => {
          const set = this.getOrCreateSet(key);
          let added = 0;
          for (const m of members) {
            if (!set.has(m)) {
              set.add(m);
              added += 1;
            }
          }
          return added;
        });
        return pipe;
      },
      exec: async <TResult extends unknown[] = unknown[]>(): Promise<TResult> => {
        return ops.map((fn) => fn()) as TResult;
      },
    };

    return pipe as unknown as ReturnType<ProgressQueueRedisClient["pipeline"]>;
  }
}

describe("Etapa 2.1 — Confiabilidade da fila de progresso", () => {
  let redis: MockProgressRedis;

  beforeEach(() => {
    redis = new MockProgressRedis();
  });

  it("preserva comportamento fail-closed de verifyCronSecret", () => {
    const prevSecret = process.env.CRON_SECRET;
    const prevEnv = process.env.NODE_ENV;
    try {
      delete process.env.CRON_SECRET;
      process.env.NODE_ENV = "production";
      assert.equal(verifyCronSecret(new Request("http://localhost/api/cron/drain-progress")), false);

      process.env.CRON_SECRET = "top-secret";
      assert.equal(
        verifyCronSecret(
          new Request("http://localhost/api/cron/drain-progress", {
            headers: { authorization: "Bearer top-secret" },
          }),
        ),
        true,
      );
      assert.equal(
        verifyCronSecret(
          new Request("http://localhost/api/cron/drain-progress", {
            headers: { "x-cron-secret": "wrong" },
          }),
        ),
        false,
      );
    } finally {
      if (prevSecret === undefined) delete process.env.CRON_SECRET;
      else process.env.CRON_SECRET = prevSecret;
      if (prevEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevEnv;
    }
  });

  it("1. cria lote de processamento sem TTL destrutivo na lista prog:proc:<batchId>", async () => {
    assert.equal(
      DRAIN_TO_PROCESSING_SCRIPT.includes("EXPIRE"),
      false,
      "DRAIN_TO_PROCESSING_SCRIPT não pode definir EXPIRE na lista de processamento",
    );

    await recordProgressInRedis(
      {
        userKey: "u1",
        episodeId: "ep1",
        position: 120,
        duration: 1400,
        event: "interval",
      },
      { redisOverride: redis, nowMs: redis.nowMs },
    );

    const drained = await drainProgressFromQueue(500, {
      redisOverride: redis,
      nowMs: redis.nowMs,
      batchId: "batch-no-ttl",
    });

    assert.equal(drained.batchId, "batch-no-ttl");
    assert.equal(drained.items.length, 1);

    const procKey = `${PROGRESS_PROC_KEY_PREFIX}batch-no-ttl`;
    assert.deepEqual(redis.lists.get(procKey), ["u1|ep1"]);
    assert.equal(redis.ttls.has(procKey), false, "Lista prog:proc:<batchId> não pode ter TTL");
    assert.equal(redis.expiresAt.has(procKey), false);
    assert.equal(
      redis.zsets.get(PROGRESS_LEASES_KEY)?.get("batch-no-ttl"),
      redis.nowMs + PROGRESS_LEASE_TTL_MS,
    );

    // Avança o relógio muito além do prazo do lease (600s > 300s) sem rodar recuperação:
    // os dados do lote NÃO podem ter expirado no Redis.
    redis.nowMs += 600_000;
    const rec = await recoverExpiredProgressLeases({
      redisOverride: redis,
      nowMs: redis.nowMs,
    });
    assert.equal(rec.ok, true);
    assert.equal(rec.recoveredBatches, 1);
    assert.equal(rec.recoveredItems, 1);
    assert.equal(redis.sets.get(PROGRESS_DIRTY_SET_KEY)?.has("u1|ep1"), true);
  });

  it("2. recupera lote com lease vencido e permite novo dreno completo", async () => {
    await recordProgressInRedis(
      {
        userKey: "u2",
        episodeId: "ep7",
        position: 340,
        duration: 1420,
        event: "pause",
      },
      { redisOverride: redis, nowMs: redis.nowMs },
    );

    const batchA = await drainProgressFromQueue(500, {
      redisOverride: redis,
      nowMs: redis.nowMs,
      batchId: "batch-a",
    });
    assert.equal(batchA.items.length, 1);
    assert.equal(redis.sets.get(PROGRESS_DIRTY_SET_KEY)?.size ?? 0, 0);

    // Worker A trava além de 300s
    redis.nowMs += PROGRESS_LEASE_TTL_MS + 1;

    const batchB = await drainProgressFromQueue(500, {
      redisOverride: redis,
      nowMs: redis.nowMs,
      batchId: "batch-b",
    });

    assert.equal(batchB.recovery?.ok, true);
    assert.equal(batchB.recovery?.recoveredBatches, 1);
    assert.equal(batchB.recovery?.recoveredItems, 1);
    assert.equal(batchB.items.length, 1);
    assert.equal(batchB.items[0].userKey, "u2");
    assert.equal(batchB.items[0].episodeId, "ep7");
    assert.equal(batchB.items[0].position, 340);

    // Lista antiga e lease antigo removidos; novo lote ativo
    assert.equal(redis.lists.has(`${PROGRESS_PROC_KEY_PREFIX}batch-a`), false);
    assert.equal(redis.zsets.get(PROGRESS_LEASES_KEY)?.has("batch-a"), false);
    assert.deepEqual(redis.lists.get(`${PROGRESS_PROC_KEY_PREFIX}batch-b`), ["u2|ep7"]);
    assert.equal(redis.zsets.get(PROGRESS_LEASES_KEY)?.has("batch-b"), true);
  });

  it("3. realiza recuperação atômica via Lua único: SADD antes de DEL e ZREM, sem perda", async () => {
    redis.hashes.set("prog:u3:ep1", {
      position: "99",
      duration: "1000",
      event: "seek",
      updated_at: new Date(redis.nowMs).toISOString(),
    });
    redis.lists.set(`${PROGRESS_PROC_KEY_PREFIX}batch-atomic`, ["u3|ep1", "u3|ep2"]);
    redis.zsets.set(
      PROGRESS_LEASES_KEY,
      new Map([["batch-atomic", redis.nowMs - 10]]),
    );

    const evalBefore = redis.evalCount;
    const pipeBefore = redis.pipelineCount;
    redis.opLog = [];

    const recovery = await recoverExpiredProgressLeases({
      redisOverride: redis,
      nowMs: redis.nowMs,
    });

    assert.equal(recovery.ok, true);
    assert.equal(recovery.recoveredBatches, 1);
    assert.equal(recovery.recoveredItems, 2);
    // Deve usar exatamente 1 EVAL Lua atômico e 0 pipelines separados
    assert.equal(redis.evalCount - evalBefore, 1);
    assert.equal(redis.pipelineCount - pipeBefore, 0);

    // Ordem estrita: SADD -> DEL -> ZREM
    assert.deepEqual(redis.opLog, [
      "RECOVER_SADD:batch-atomic:2",
      "RECOVER_DEL:batch-atomic",
      "RECOVER_ZREM:batch-atomic",
    ]);

    // Idempotência: segunda execução não duplica nem falha
    const second = await recoverExpiredProgressLeases({
      redisOverride: redis,
      nowMs: redis.nowMs,
    });
    assert.equal(second.ok, true);
    assert.equal(second.recoveredBatches, 0);
  });

  it("4. recupera múltiplos lotes vencidos preservando lotes ainda válidos e registra inconsistências", async () => {
    const t0 = redis.nowMs;
    redis.lists.set(`${PROGRESS_PROC_KEY_PREFIX}exp-1`, ["u1|ep1", "u2|ep2"]);
    redis.lists.set(`${PROGRESS_PROC_KEY_PREFIX}exp-2`, ["u3|ep3"]);
    // exp-missing não tem lista (inconsistência) e exp-empty tem lista vazia
    redis.lists.set(`${PROGRESS_PROC_KEY_PREFIX}exp-empty`, []);
    redis.lists.set(`${PROGRESS_PROC_KEY_PREFIX}active-1`, ["u4|ep4"]);

    redis.zsets.set(
      PROGRESS_LEASES_KEY,
      new Map([
        ["exp-1", t0 - 5000],
        ["exp-2", t0],
        ["exp-missing", t0 - 1000],
        ["exp-empty", t0 - 500],
        ["active-1", t0 + 120_000],
      ]),
    );

    const warnings: unknown[][] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args);

    try {
      const recovery = await recoverExpiredProgressLeases({
        redisOverride: redis,
        nowMs: t0,
      });

      assert.equal(recovery.ok, true);
      assert.equal(recovery.recoveredBatches, 4);
      assert.equal(recovery.recoveredItems, 3);
      assert.equal(recovery.inconsistencies.length, 2);
      assert.deepEqual(
        recovery.inconsistencies.map((i) => ({ batchId: i.batchId, status: i.status })),
        [
          { batchId: "exp-missing", status: "missing_list" },
          { batchId: "exp-empty", status: "empty_list" },
        ],
      );
      assert.equal(warnings.length >= 2, true);

      const dirty = redis.sets.get(PROGRESS_DIRTY_SET_KEY)!;
      assert.equal(dirty.has("u1|ep1"), true);
      assert.equal(dirty.has("u2|ep2"), true);
      assert.equal(dirty.has("u3|ep3"), true);
      assert.equal(dirty.has("u4|ep4"), false);

      // Lote ativo permanece intacto
      assert.deepEqual(redis.lists.get(`${PROGRESS_PROC_KEY_PREFIX}active-1`), [
        "u4|ep4",
      ]);
      assert.equal(
        redis.zsets.get(PROGRESS_LEASES_KEY)?.get("active-1"),
        t0 + 120_000,
      );
    } finally {
      console.warn = origWarn;
    }
  });

  it("5. preserva leases e dados quando Redis está indisponível durante recuperação", async () => {
    redis.lists.set(`${PROGRESS_PROC_KEY_PREFIX}b-down`, ["u5|ep9"]);
    redis.zsets.set(
      PROGRESS_LEASES_KEY,
      new Map([["b-down", redis.nowMs - 1000]]),
    );

    redis.failOnScript = (script) => {
      if (script === RECOVER_EXPIRED_LEASES_SCRIPT) {
        return new Error("ECONNREFUSED Redis unavailable");
      }
      return null;
    };

    const origErr = console.error;
    console.error = () => {};
    try {
      const rec = await recoverExpiredProgressLeases({
        redisOverride: redis,
        nowMs: redis.nowMs,
      });
      assert.equal(rec.ok, false);
      assert.ok(rec.error?.includes("Redis unavailable"));

      // Nem a lista nem o lease podem ter sido removidos
      assert.deepEqual(redis.lists.get(`${PROGRESS_PROC_KEY_PREFIX}b-down`), [
        "u5|ep9",
      ]);
      assert.equal(redis.zsets.get(PROGRESS_LEASES_KEY)?.has("b-down"), true);

      // drainProgressFromQueue não deve mascarar a indisponibilidade com sucesso vazio
      await assert.rejects(() =>
        drainProgressFromQueue(500, { redisOverride: redis, nowMs: redis.nowMs }),
      );
    } finally {
      console.error = origErr;
    }

    // Quando Redis volta, recuperação conclui sem perda
    redis.failOnScript = null;
    const recAfter = await recoverExpiredProgressLeases({
      redisOverride: redis,
      nowMs: redis.nowMs,
    });
    assert.equal(recAfter.ok, true);
    assert.equal(recAfter.recoveredItems, 1);
    assert.equal(redis.sets.get(PROGRESS_DIRTY_SET_KEY)?.has("u5|ep9"), true);
  });

  it("6. confirma ACK de lote válido removendo apenas a lista e o lease do próprio batchId", async () => {
    await recordProgressInRedis(
      {
        userKey: "u6",
        episodeId: "ep1",
        position: 50,
        duration: 1000,
        event: "interval",
      },
      { redisOverride: redis, nowMs: redis.nowMs },
    );
    await recordProgressInRedis(
      {
        userKey: "u6b",
        episodeId: "ep2",
        position: 80,
        duration: 1000,
        event: "interval",
      },
      { redisOverride: redis, nowMs: redis.nowMs },
    );

    const b1 = await drainProgressFromQueue(1, {
      redisOverride: redis,
      nowMs: redis.nowMs,
      batchId: "b-valid-1",
    });
    const b2 = await drainProgressFromQueue(1, {
      redisOverride: redis,
      nowMs: redis.nowMs,
      batchId: "b-valid-2",
    });
    assert.equal(b1.items.length, 1);
    assert.equal(b2.items.length, 1);

    const ack1 = await ackDrainedProgress("b-valid-1", {
      redisOverride: redis,
      nowMs: redis.nowMs + 10_000,
    });
    assert.equal(ack1.acked, true);
    assert.equal(ack1.reason, "ok");
    assert.equal(ack1.deletedList, 1);
    assert.equal(ack1.removedLease, 1);

    // Somente b-valid-1 foi removido; b-valid-2 continua intacto
    assert.equal(redis.lists.has(`${PROGRESS_PROC_KEY_PREFIX}b-valid-1`), false);
    assert.equal(redis.zsets.get(PROGRESS_LEASES_KEY)?.has("b-valid-1"), false);
    assert.equal(redis.lists.has(`${PROGRESS_PROC_KEY_PREFIX}b-valid-2`), true);
    assert.equal(redis.zsets.get(PROGRESS_LEASES_KEY)?.has("b-valid-2"), true);
  });

  it("7. rejeita ACK de lote inexistente ou já recuperado sem afetar outros lotes", async () => {
    const missingAck = await ackDrainedProgress("b-never-existed", {
      redisOverride: redis,
      nowMs: redis.nowMs,
    });
    assert.equal(missingAck.acked, false);
    assert.equal(missingAck.reason, "missing_lease");

    await recordProgressInRedis(
      {
        userKey: "u7",
        episodeId: "ep3",
        position: 200,
        duration: 1400,
        event: "pause",
      },
      { redisOverride: redis, nowMs: redis.nowMs },
    );

    await drainProgressFromQueue(500, {
      redisOverride: redis,
      nowMs: redis.nowMs,
      batchId: "b-old-7",
    });

    redis.nowMs += PROGRESS_LEASE_TTL_MS + 10;
    await drainProgressFromQueue(500, {
      redisOverride: redis,
      nowMs: redis.nowMs,
      batchId: "b-new-7",
    });

    const staleAck = await ackDrainedProgress("b-old-7", {
      redisOverride: redis,
      nowMs: redis.nowMs,
    });
    assert.equal(staleAck.acked, false);
    assert.equal(staleAck.reason, "missing_lease");
    assert.equal(redis.lists.has(`${PROGRESS_PROC_KEY_PREFIX}b-new-7`), true);
    assert.equal(redis.zsets.get(PROGRESS_LEASES_KEY)?.has("b-new-7"), true);
  });

  it("8. impede worker antigo atrasado de confirmar ou destruir processamento mais recente", async () => {
    await recordProgressInRedis(
      {
        userKey: "u8",
        episodeId: "ep10",
        position: 400,
        duration: 1400,
        event: "interval",
      },
      { redisOverride: redis, nowMs: redis.nowMs },
    );

    // Worker A inicia processamento
    const batchA = await drainProgressFromQueue(500, {
      redisOverride: redis,
      nowMs: redis.nowMs,
      batchId: "worker-a",
    });
    assert.equal(batchA.items.length, 1);

    // Tempo passa além do lease (Worker A lento)
    redis.nowMs += PROGRESS_LEASE_TTL_MS + 5000;

    // Caso 8a: Antes mesmo de Worker B rodar, Worker A com lease expirado não pode confirmar
    const expiredAck = await ackDrainedProgress("worker-a", {
      redisOverride: redis,
      nowMs: redis.nowMs,
    });
    assert.equal(expiredAck.acked, false);
    assert.equal(expiredAck.reason, "expired_lease");
    assert.equal(redis.lists.has(`${PROGRESS_PROC_KEY_PREFIX}worker-a`), true);
    assert.equal(redis.zsets.get(PROGRESS_LEASES_KEY)?.has("worker-a"), true);

    // Caso 8b: Worker B recupera lote e inicia novo processamento
    const batchB = await drainProgressFromQueue(500, {
      redisOverride: redis,
      nowMs: redis.nowMs,
      batchId: "worker-b",
    });
    assert.equal(batchB.items.length, 1);

    // Worker A tenta ACK tardio -> rejeitado, sem tocar em worker-b
    const lateAckA = await ackDrainedProgress("worker-a", {
      redisOverride: redis,
      nowMs: redis.nowMs + 1000,
    });
    assert.equal(lateAckA.acked, false);
    assert.equal(lateAckA.reason, "missing_lease");
    assert.deepEqual(redis.lists.get(`${PROGRESS_PROC_KEY_PREFIX}worker-b`), ["u8|ep10"]);
    assert.equal(redis.zsets.get(PROGRESS_LEASES_KEY)?.has("worker-b"), true);

    // Worker B conclui e confirma com sucesso; depois Worker A falha e tenta requeue -> rejeitado!
    const ackB = await ackDrainedProgress("worker-b", {
      redisOverride: redis,
      nowMs: redis.nowMs + 2000,
    });
    assert.equal(ackB.acked, true);

    const lateRequeueA = await requeueProgressItems(batchA.items, "worker-a", {
      redisOverride: redis,
      nowMs: redis.nowMs + 2000,
    });
    assert.equal(lateRequeueA.requeued, false);
    assert.equal(lateRequeueA.reason, "missing_lease");
    assert.equal(redis.sets.get(PROGRESS_DIRTY_SET_KEY)?.size ?? 0, 0);
  });

  it("9. preserva novo progresso chegando enquanto identificador anterior está em processamento", async () => {
    const t0 = redis.nowMs;
    await recordProgressInRedis(
      {
        userKey: "u9",
        episodeId: "ep1",
        position: 100,
        duration: 1400,
        event: "interval",
      },
      { redisOverride: redis, nowMs: t0 },
    );

    const batch1 = await drainProgressFromQueue(500, {
      redisOverride: redis,
      nowMs: t0 + 100,
      batchId: "b-inflight",
    });
    assert.equal(batch1.items[0].position, 100);

    // Novo progresso chega >5s depois enquanto b-inflight ainda está em processamento
    const t2 = t0 + 6000;
    redis.nowMs = t2;
    const write2 = await recordProgressInRedis(
      {
        userKey: "u9",
        episodeId: "ep1",
        position: 275,
        duration: 1400,
        event: "seek",
      },
      { redisOverride: redis, nowMs: t2 },
    );
    assert.equal(write2.accepted, true);

    // Worker 1 confirma b-inflight: NÃO deve remover u9|ep1 de prog:dirty nem apagar o hash atualizado
    const ack1 = await ackDrainedProgress("b-inflight", {
      redisOverride: redis,
      nowMs: t2 + 50,
    });
    assert.equal(ack1.acked, true);
    assert.equal(redis.sets.get(PROGRESS_DIRTY_SET_KEY)?.has("u9|ep1"), true);

    const cached = await getProgressFromRedis("u9", "ep1", { redisOverride: redis });
    assert.equal(cached?.position, 275);

    // Próximo dreno lê o progresso mais recente (275)
    const batch2 = await drainProgressFromQueue(500, {
      redisOverride: redis,
      nowMs: t2 + 100,
      batchId: "b-next",
    });
    assert.equal(batch2.items.length, 1);
    assert.equal(batch2.items[0].position, 275);
  });

  it("10. detecta e registra hash inexistente durante o dreno sem descartar silenciosamente nem deixar órfãos", async () => {
    // Caso A: lote misto (1 hash ausente + 1 válido)
    const dirty = redis.sets.get(PROGRESS_DIRTY_SET_KEY) ?? new Set<string>();
    dirty.add("u10|ep_missing");
    redis.sets.set(PROGRESS_DIRTY_SET_KEY, dirty);

    await recordProgressInRedis(
      {
        userKey: "u10",
        episodeId: "ep_ok",
        position: 500,
        duration: 1500,
        event: "interval",
      },
      { redisOverride: redis, nowMs: redis.nowMs },
    );

    const warnings: unknown[][] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args);

    try {
      const mixed = await drainProgressFromQueue(500, {
        redisOverride: redis,
        nowMs: redis.nowMs,
        batchId: "b-mixed",
      });
      assert.equal(mixed.items.length, 1);
      assert.equal(mixed.items[0].episodeId, "ep_ok");
      assert.deepEqual(mixed.missingHashes, ["u10|ep_missing"]);
      assert.equal(warnings.length >= 1, true);

      await ackDrainedProgress("b-mixed", {
        redisOverride: redis,
        nowMs: redis.nowMs + 100,
      });

      // Caso B: lote com SOMENTE hash ausente via handler do cron -> registra e confirma ACK para não gerar órfão
      redis.sets.set(PROGRESS_DIRTY_SET_KEY, new Set(["u10|ep_only_missing"]));
      const res = await handleDrainProgressRequest(
        new Request("http://localhost/api/cron/drain-progress"),
        {
          verifyCronSecret: () => true,
          drainProgressFromQueue: (lim) =>
            drainProgressFromQueue(lim, {
              redisOverride: redis,
              nowMs: redis.nowMs,
              batchId: "b-only-missing",
            }),
          ackDrainedProgress: (id) =>
            ackDrainedProgress(id, { redisOverride: redis, nowMs: redis.nowMs + 10 }),
        },
      );
      assert.equal(res.status, 200);
      const json = (await res.json()) as {
        drained: number;
        acked: boolean;
        missingHashes: number;
      };
      assert.equal(json.drained, 0);
      assert.equal(json.acked, true);
      assert.equal(json.missingHashes, 1);
      assert.equal(redis.lists.has(`${PROGRESS_PROC_KEY_PREFIX}b-only-missing`), false);
      assert.equal(redis.zsets.get(PROGRESS_LEASES_KEY)?.has("b-only-missing"), false);
    } finally {
      console.warn = origWarn;
    }
  });

  it("11. duas execuções concorrentes de dreno recebem lotes disjuntos e independentes", async () => {
    for (let i = 1; i <= 4; i++) {
      await recordProgressInRedis(
        {
          userKey: `u11-${i}`,
          episodeId: `ep-${i}`,
          position: i * 100,
          duration: 1500,
          event: "interval",
        },
        { redisOverride: redis, nowMs: redis.nowMs },
      );
    }

    const [b1, b2] = await Promise.all([
      drainProgressFromQueue(2, { redisOverride: redis, nowMs: redis.nowMs }),
      drainProgressFromQueue(2, { redisOverride: redis, nowMs: redis.nowMs }),
    ]);

    assert.notEqual(b1.batchId, b2.batchId);
    assert.equal(b1.items.length, 2);
    assert.equal(b2.items.length, 2);

    const ids1 = new Set(b1.items.map((x) => `${x.userKey}|${x.episodeId}`));
    const ids2 = new Set(b2.items.map((x) => `${x.userKey}|${x.episodeId}`));
    for (const id of ids1) {
      assert.equal(ids2.has(id), false, "Lotes concorrentes não podem sobrepor itens");
    }
    assert.equal(ids1.size + ids2.size, 4);
    assert.equal(redis.sets.get(PROGRESS_DIRTY_SET_KEY)?.size ?? 0, 0);

    // ACKing b1 não interfere em b2
    const ack1 = await ackDrainedProgress(b1.batchId, {
      redisOverride: redis,
      nowMs: redis.nowMs + 100,
    });
    assert.equal(ack1.acked, true);
    assert.equal(redis.lists.has(`${PROGRESS_PROC_KEY_PREFIX}${b2.batchId}`), true);
    assert.equal(redis.zsets.get(PROGRESS_LEASES_KEY)?.has(b2.batchId), true);
  });

  it("12. falha durante persistência no Neon realiza requeue atômico e permite recuperação posterior", async () => {
    await recordProgressInRedis(
      {
        userKey: "u12",
        episodeId: "ep5",
        position: 620,
        duration: 1440,
        event: "hide",
      },
      { redisOverride: redis, nowMs: redis.nowMs },
    );

    const upsertedRows: unknown[] = [];
    let shouldFailSql = true;

    const mockSql = {
      query: async (_q: string, params: unknown[]) => {
        if (shouldFailSql) {
          throw new Error("Neon connection timeout");
        }
        upsertedRows.push(params);
        return [];
      },
    } as unknown as Awaited<ReturnType<typeof getSql>>;

    const origErr = console.error;
    console.error = () => {};
    try {
      // 12a. Falha no Neon -> cron retorna 500 e requeueProgressItems devolve item atomicamente a prog:dirty
      const failRes = await handleDrainProgressRequest(
        new Request("http://localhost/api/cron/drain-progress"),
        {
          verifyCronSecret: () => true,
          getSql: async () => mockSql,
          drainProgressFromQueue: (lim) =>
            drainProgressFromQueue(lim, {
              redisOverride: redis,
              nowMs: redis.nowMs,
              batchId: "b-neon-fail-1",
            }),
          ackDrainedProgress: (id) =>
            ackDrainedProgress(id, { redisOverride: redis, nowMs: redis.nowMs }),
          requeueProgressItems: (items, id) =>
            requeueProgressItems(items, id, {
              redisOverride: redis,
              nowMs: redis.nowMs,
            }),
        },
      );

      assert.equal(failRes.status, 500);
      assert.equal(redis.sets.get(PROGRESS_DIRTY_SET_KEY)?.has("u12|ep5"), true);
      assert.equal(redis.lists.has(`${PROGRESS_PROC_KEY_PREFIX}b-neon-fail-1`), false);
      assert.equal(redis.zsets.get(PROGRESS_LEASES_KEY)?.has("b-neon-fail-1"), false);

      // 12b. Nova execução com Neon recuperado persiste e confirma ACK
      shouldFailSql = false;
      const okRes = await handleDrainProgressRequest(
        new Request("http://localhost/api/cron/drain-progress"),
        {
          verifyCronSecret: () => true,
          getSql: async () => mockSql,
          drainProgressFromQueue: (lim) =>
            drainProgressFromQueue(lim, {
              redisOverride: redis,
              nowMs: redis.nowMs + 1000,
              batchId: "b-neon-ok-1",
            }),
          ackDrainedProgress: (id) =>
            ackDrainedProgress(id, {
              redisOverride: redis,
              nowMs: redis.nowMs + 1500,
            }),
          requeueProgressItems: (items, id) =>
            requeueProgressItems(items, id, {
              redisOverride: redis,
              nowMs: redis.nowMs + 1500,
            }),
        },
      );

      assert.equal(okRes.status, 200);
      const okJson = (await okRes.json()) as { drained: number; acked: boolean };
      assert.equal(okJson.drained, 1);
      assert.equal(okJson.acked, true);
      assert.equal(upsertedRows.length, 1);

      // 12c. Cenário duplo: Neon falha E requeue falha -> lote fica seguro em prog:proc + lease até expirar e ser recuperado
      await recordProgressInRedis(
        {
          userKey: "u12b",
          episodeId: "ep8",
          position: 900,
          duration: 1440,
          event: "pause",
        },
        { redisOverride: redis, nowMs: redis.nowMs + 10_000 },
      );

      shouldFailSql = true;
      const failBothRes = await handleDrainProgressRequest(
        new Request("http://localhost/api/cron/drain-progress"),
        {
          verifyCronSecret: () => true,
          getSql: async () => mockSql,
          drainProgressFromQueue: (lim) =>
            drainProgressFromQueue(lim, {
              redisOverride: redis,
              nowMs: redis.nowMs + 10_000,
              batchId: "b-neon-fail-2",
            }),
          requeueProgressItems: async () => {
            throw new Error("Transient Redis error on requeue");
          },
        },
      );
      assert.equal(failBothRes.status, 500);
      assert.deepEqual(redis.lists.get(`${PROGRESS_PROC_KEY_PREFIX}b-neon-fail-2`), [
        "u12b|ep8",
      ]);
      assert.equal(redis.zsets.get(PROGRESS_LEASES_KEY)?.has("b-neon-fail-2"), true);

      // Após vencer o lease, próximo dreno recupera e persiste no Neon
      shouldFailSql = false;
      const recoveredNow = redis.nowMs + 10_000 + PROGRESS_LEASE_TTL_MS + 1;
      const recoveredRes = await handleDrainProgressRequest(
        new Request("http://localhost/api/cron/drain-progress"),
        {
          verifyCronSecret: () => true,
          getSql: async () => mockSql,
          drainProgressFromQueue: (lim) =>
            drainProgressFromQueue(lim, {
              redisOverride: redis,
              nowMs: recoveredNow,
              batchId: "b-neon-recovered-2",
            }),
          ackDrainedProgress: (id) =>
            ackDrainedProgress(id, {
              redisOverride: redis,
              nowMs: recoveredNow + 500,
            }),
        },
      );
      assert.equal(recoveredRes.status, 200);
      assert.equal(upsertedRows.length, 2);
      assert.equal(redis.lists.has(`${PROGRESS_PROC_KEY_PREFIX}b-neon-fail-2`), false);
      assert.equal(redis.lists.has(`${PROGRESS_PROC_KEY_PREFIX}b-neon-recovered-2`), false);
    } finally {
      console.error = origErr;
    }
  });

  it("migra eventual fila legada prog:queue atomicamente antes do dreno", async () => {
    redis.lists.set(LEGACY_PROGRESS_QUEUE_KEY, ["u-leg|ep1"]);
    redis.hashes.set("prog:u-leg:ep1", {
      position: "42",
      duration: "1000",
      event: "interval",
      updated_at: new Date(redis.nowMs).toISOString(),
    });

    const drained = await drainProgressFromQueue(500, {
      redisOverride: redis,
      nowMs: redis.nowMs,
      batchId: "b-legacy",
    });

    assert.equal(drained.items.length, 1);
    assert.equal(drained.items[0].userKey, "u-leg");
    assert.equal(drained.items[0].position, 42);
    assert.equal(redis.lists.has(LEGACY_PROGRESS_QUEUE_KEY), false);
    assert.deepEqual(redis.lists.get(`${PROGRESS_PROC_KEY_PREFIX}b-legacy`), ["u-leg|ep1"]);
  });
});

async function withTempEnv<T>(
  overrides: Record<string, string | undefined>,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = new Map<string, string | undefined>();
  for (const [key, val] of Object.entries(overrides)) {
    previous.set(key, process.env[key]);
    if (val === undefined) delete process.env[key];
    else process.env[key] = val;
  }
  try {
    return await fn();
  } finally {
    for (const [key, val] of previous.entries()) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  }
}

async function withMockedGlobalFetch<T>(
  mockFetch: typeof globalThis.fetch,
  fn: () => Promise<T>,
): Promise<T> {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = mockFetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

describe("Prioridade 1 (D1 & D2) — Confiabilidade de falha, timeout e SDK @upstash/redis", () => {
  beforeEach(() => {
    resetInMemoryProgressQueueForTests();
  });

  it("13. D1 — Redis não configurado segue política explícita de ambiente (memória em dev, erro em produção/config parcial)", async () => {
    await withTempEnv(
      {
        NODE_ENV: "development",
        UPSTASH_REDIS_REST_URL: undefined,
        UPSTASH_REDIS_REST_TOKEN: undefined,
        HIKARI_PROGRESS_REQUIRE_REDIS: undefined,
      },
      async () => {
        const res = await recordProgressInRedis({
          userKey: "u-dev",
          episodeId: "ep1",
          position: 45,
          duration: 1200,
          event: "interval",
        });
        assert.equal(res.accepted, true);
        assert.equal(res.storage, "memory");

        const cached = await getProgressFromRedis("u-dev", "ep1", {
          redisOverride: null,
        });
        assert.deepEqual(cached, { position: 45, duration: 1200 });
      },
    );

    resetInMemoryProgressQueueForTests();

    await withTempEnv(
      {
        NODE_ENV: "production",
        UPSTASH_REDIS_REST_URL: undefined,
        UPSTASH_REDIS_REST_TOKEN: undefined,
        HIKARI_PROGRESS_REQUIRE_REDIS: undefined,
      },
      async () => {
        await assert.rejects(
          () =>
            recordProgressInRedis({
              userKey: "u-prod",
              episodeId: "ep1",
              position: 60,
              duration: 1200,
              event: "interval",
            }),
          (err: unknown) => err instanceof ProgressRedisUnavailableError,
        );
        const memAfter = await getProgressFromRedis("u-prod", "ep1", {
          redisOverride: null,
        });
        assert.equal(memAfter, null);
      },
    );

    await withTempEnv(
      {
        NODE_ENV: "development",
        UPSTASH_REDIS_REST_URL: "https://only-url.upstash.local",
        UPSTASH_REDIS_REST_TOKEN: undefined,
      },
      async () => {
        await assert.rejects(
          () =>
            recordProgressInRedis({
              userKey: "u-partial",
              episodeId: "ep1",
              position: 10,
              duration: 1200,
              event: "interval",
            }),
          (err: unknown) => err instanceof ProgressRedisUnavailableError,
        );
      },
    );
  });

  it("14. D1 — Redis configurado e falhando propaga erro, sem retorno de sucesso falso nem fallback em memória (SDK real + fetch local)", async () => {
    const origErr = console.error;
    console.error = () => {};
    try {
      await withTempEnv(
        {
          NODE_ENV: "development",
          UPSTASH_REDIS_REST_URL: "https://isolated-upstash.test",
          UPSTASH_REDIS_REST_TOKEN: "isolated-token",
        },
        async () => {
          await withMockedGlobalFetch(
            (async () =>
              new Response(JSON.stringify({ error: "ERR simulated redis down" }), {
                status: 500,
                headers: { "Content-Type": "application/json" },
              })) as typeof globalThis.fetch,
            async () => {
              await assert.rejects(() =>
                recordProgressInRedis({
                  userKey: "u-fail-real",
                  episodeId: "ep2",
                  position: 150,
                  duration: 1400,
                  event: "pause",
                }),
              );
            },
          );
        },
      );

      // Confirma que absolutamente nada foi gravado no fallback em memória
      const memItem = await getProgressFromRedis("u-fail-real", "ep2", {
        redisOverride: null,
      });
      assert.equal(memItem, null);
      const memDrained = await drainProgressFromQueue(100, {
        redisOverride: null,
      });
      assert.equal(memDrained.items.length, 0);
    } finally {
      console.error = origErr;
    }
  });

  it("15. D1 — Endpoint POST /api/progress retorna 503/504 (nunca 204) quando persistência Redis falha ou está ausente em produção", async () => {
    const origErr = console.error;
    console.error = () => {};
    try {
      const makeReq = () =>
        new Request("http://localhost/api/progress", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            episodeId: "ep-100",
            position: 120,
            duration: 1440,
            sessionId: "sess-1",
            event: "interval",
          }),
        });

      // Sucesso -> 204
      const okRes = await handleProgressPostRequest(makeReq(), {
        resolveProgressUserKey: async () => "u-api",
        recordProgressInRedis: async () => ({ accepted: true, storage: "redis" }),
      });
      assert.equal(okRes.status, 204);

      // Rate limit -> 202
      const rlRes = await handleProgressPostRequest(makeReq(), {
        resolveProgressUserKey: async () => "u-api",
        recordProgressInRedis: async () => ({ accepted: false, storage: "redis" }),
      });
      assert.equal(rlRes.status, 202);

      // Timeout Redis -> 504
      const timeoutRes = await handleProgressPostRequest(makeReq(), {
        resolveProgressUserKey: async () => "u-api",
        recordProgressInRedis: async () => {
          throw new Error("Redis timeout");
        },
      });
      assert.equal(timeoutRes.status, 504);

      // Falha real via caminho de produção (sem deps override, com Redis configurado e fetch falhando) -> 503
      await withTempEnv(
        {
          NODE_ENV: "production",
          UPSTASH_REDIS_REST_URL: "https://isolated-upstash.test",
          UPSTASH_REDIS_REST_TOKEN: "isolated-token",
        },
        async () => {
          await withMockedGlobalFetch(
            (async () => {
              throw new TypeError("ECONNREFUSED");
            }) as typeof globalThis.fetch,
            async () => {
              const failRes = await handleProgressPostRequest(makeReq(), {
                resolveProgressUserKey: async () => "u-api",
              });
              assert.equal(failRes.status, 503);
            },
          );
        },
      );

      // Produção sem Redis configurado -> 503 (nunca 204)
      await withTempEnv(
        {
          NODE_ENV: "production",
          UPSTASH_REDIS_REST_URL: undefined,
          UPSTASH_REDIS_REST_TOKEN: undefined,
          HIKARI_PROGRESS_REQUIRE_REDIS: undefined,
        },
        async () => {
          const unconfiguredRes = await handleProgressPostRequest(makeReq(), {
            resolveProgressUserKey: async () => "u-api",
          });
          assert.equal(unconfiguredRes.status, 503);
        },
      );
    } finally {
      console.error = origErr;
    }
  });

  it("16. D2 — SDK real (@upstash/redis@1.41.1): scripts Lua rodam sem retry automático (1 tentativa) enquanto leituras idempotentes têm retry curto", async () => {
    assert.equal(PROGRESS_QUEUE_MUTATION_RETRY_CONFIG, false);
    assert.equal(PROGRESS_QUEUE_READ_RETRY_CONFIG.retries, 1);

    const origErr = console.error;
    const origWarn = console.warn;
    console.error = () => {};
    console.warn = () => {};

    try {
      await withTempEnv(
        {
          NODE_ENV: "production",
          UPSTASH_REDIS_REST_URL: "https://isolated-upstash.test",
          UPSTASH_REDIS_REST_TOKEN: "isolated-token",
        },
        async () => {
          // 16a. Mutação Lua (recordProgressInRedis) em erro de rede: exatamente 1 fetch, zero retries
          let mutationFetchCalls = 0;
          await withMockedGlobalFetch(
            (async () => {
              mutationFetchCalls += 1;
              throw new TypeError("transient network failure");
            }) as typeof globalThis.fetch,
            async () => {
              await assert.rejects(() =>
                recordProgressInRedis({
                  userKey: "u-retry-mut",
                  episodeId: "ep1",
                  position: 50,
                  duration: 1000,
                  event: "interval",
                }),
              );
            },
          );
          assert.equal(
            mutationFetchCalls,
            1,
            "Operação Lua de gravação não pode sofrer retry automático no SDK",
          );

          // 16b. Mutação Lua DRAIN_TO_PROCESSING_SCRIPT não pode sofrer retry após erro de rede
          const calledScripts: string[] = [];
          await withMockedGlobalFetch(
            (async (_input, init) => {
              const parsed = JSON.parse(String(init?.body ?? "[]")) as unknown[];
              const scriptBody = typeof parsed[1] === "string" ? parsed[1] : "";
              calledScripts.push(String(parsed[0] ?? ""));
              if (scriptBody === RECOVER_EXPIRED_LEASES_SCRIPT) {
                return new Response(JSON.stringify({ result: [] }), { status: 200 });
              }
              if (scriptBody === MIGRATE_LEGACY_PROGRESS_QUEUE_SCRIPT) {
                return new Response(JSON.stringify({ result: 0 }), { status: 200 });
              }
              if (scriptBody === DRAIN_TO_PROCESSING_SCRIPT) {
                throw new TypeError("socket hang up after eval");
              }
              return new Response(JSON.stringify({ result: [] }), { status: 200 });
            }) as typeof globalThis.fetch,
            async () => {
              await assert.rejects(() => drainProgressFromQueue(100));
            },
          );
          assert.equal(
            calledScripts.filter((c) => c === "eval").length,
            3,
            "recover + migrate + drain devem executar exatamente 1 vez cada (sem retry no drain)",
          );

          // 16c. Leitura idempotente (getProgressFromRedis): 1 falha transitória + 1 retry = 2 chamadas e sucesso
          let readFetchCalls = 0;
          const readResult = await withMockedGlobalFetch(
            (async () => {
              readFetchCalls += 1;
              if (readFetchCalls === 1) {
                throw new TypeError("transient read glitch");
              }
              return new Response(
                JSON.stringify({
                  result: ["position", "321", "duration", "1400"],
                }),
                { status: 200 },
              );
            }) as typeof globalThis.fetch,
            () => getProgressFromRedis("u-retry-read", "ep1"),
          );
          assert.equal(readFetchCalls, 2);
          assert.deepEqual(readResult, { position: 321, duration: 1400 });

          // 16d. Leitura idempotente em lote (hgetallBatch via pipeline): 1 falha transitória + 1 retry = 2 chamadas no /pipeline
          let drainEvalCalls = 0;
          let pipelineReadCalls = 0;
          const retriedDrain = await withMockedGlobalFetch(
            (async (input, init) => {
              const url = String(input);
              if (url.endsWith("/pipeline")) {
                pipelineReadCalls += 1;
                if (pipelineReadCalls === 1) {
                  throw new TypeError("transient pipeline read glitch");
                }
                return new Response(
                  JSON.stringify([
                    { result: ["position", "88", "duration", "900", "updated_at", "2026-01-01T00:00:00.000Z"] },
                  ]),
                  { status: 200 },
                );
              }
              drainEvalCalls += 1;
              const parsed = JSON.parse(String(init?.body ?? "[]")) as unknown[];
              const scriptBody = typeof parsed[1] === "string" ? parsed[1] : "";
              if (scriptBody === RECOVER_EXPIRED_LEASES_SCRIPT) {
                return new Response(JSON.stringify({ result: [] }), { status: 200 });
              }
              if (scriptBody === MIGRATE_LEGACY_PROGRESS_QUEUE_SCRIPT) {
                return new Response(JSON.stringify({ result: 0 }), { status: 200 });
              }
              if (scriptBody === DRAIN_TO_PROCESSING_SCRIPT) {
                return new Response(JSON.stringify({ result: ["u-pipe|ep7"] }), { status: 200 });
              }
              return new Response(JSON.stringify({ result: [] }), { status: 200 });
            }) as typeof globalThis.fetch,
            () => drainProgressFromQueue(100, { batchId: "b-pipe-retry" }),
          );
          assert.equal(drainEvalCalls, 3);
          assert.equal(pipelineReadCalls, 2);
          assert.equal(retriedDrain.items.length, 1);
          assert.equal(retriedDrain.items[0].position, 88);
        },
      );
    } finally {
      console.error = origErr;
      console.warn = origWarn;
    }
  });

  it("17. D2 — SDK real (@upstash/redis@1.41.1): timeout dispara AbortSignal real no fetch e não retorna null falso", async () => {
    const origErr = console.error;
    console.error = () => {};
    try {
      await withTempEnv(
        {
          NODE_ENV: "production",
          UPSTASH_REDIS_REST_URL: "https://isolated-upstash.test",
          UPSTASH_REDIS_REST_TOKEN: "isolated-token",
        },
        async () => {
          let fetchCalls = 0;
          let abortedEvents = 0;
          let receivedSignal: AbortSignal | undefined;

          await withMockedGlobalFetch(
            ((_input, init) => {
              fetchCalls += 1;
              receivedSignal = init?.signal ?? undefined;
              return new Promise<Response>((_resolve, reject) => {
                if (receivedSignal) {
                  receivedSignal.addEventListener("abort", () => {
                    abortedEvents += 1;
                    reject(
                      receivedSignal?.reason instanceof Error
                        ? receivedSignal.reason
                        : new DOMException("Aborted", "AbortError"),
                    );
                  });
                }
              });
            }) as typeof globalThis.fetch,
            async () => {
              await assert.rejects(
                () =>
                  recordProgressInRedis(
                    {
                      userKey: "u-abort",
                      episodeId: "ep9",
                      position: 100,
                      duration: 1200,
                      event: "interval",
                    },
                    { timeoutMs: 35 },
                  ),
                (err: unknown) => isRedisTimeoutError(err),
              );
            },
          );

          assert.equal(fetchCalls, 1);
          assert.equal(receivedSignal?.aborted, true, "AbortSignal do fetch deve estar abortado");
          assert.equal(abortedEvents, 1, "Evento abort deve ter sido disparado na requisição HTTP");
        },
      );
    } finally {
      console.error = origErr;
    }
  });

  it("18. D2 — Timeout em operações de fila preserva dados, leases, ACK e requeue (MockProgressRedis)", async () => {
    const redis = new MockProgressRedis();
    const t0 = redis.nowMs;

    await recordProgressInRedis(
      {
        userKey: "u18",
        episodeId: "ep1",
        position: 500,
        duration: 1500,
        event: "interval",
      },
      { redisOverride: redis, nowMs: t0 },
    );

    const drained = await drainProgressFromQueue(500, {
      redisOverride: redis,
      nowMs: t0,
      batchId: "b-timeout-18",
    });
    assert.equal(drained.items.length, 1);

    // Simula timeout no ACK -> não destrói lista nem lease
    const origEval = redis.eval.bind(redis);
    const origWarn = console.warn;
    const origErr = console.error;
    console.warn = () => {};
    console.error = () => {};

    try {
      redis.eval = async <TArgs extends unknown[], TData = unknown>(
        script: string,
        keys: string[],
        args: TArgs,
      ): Promise<TData> => {
        if (script === ACK_DRAINED_PROGRESS_SCRIPT) {
          return new Promise<TData>(() => {});
        }
        return origEval(script, keys, args);
      };

      const ackTimedOut = await ackDrainedProgress("b-timeout-18", {
        redisOverride: redis,
        nowMs: t0 + 1000,
        timeoutMs: 20,
      });
      assert.equal(ackTimedOut.acked, false);
      assert.equal(ackTimedOut.reason, "redis_error");
      assert.equal(redis.lists.has(`${PROGRESS_PROC_KEY_PREFIX}b-timeout-18`), true);
      assert.equal(redis.zsets.get(PROGRESS_LEASES_KEY)?.has("b-timeout-18"), true);

      // Timeout na recuperação após lease vencer também preserva lista e lease
      redis.eval = async <TArgs extends unknown[], TData = unknown>(
        script: string,
        keys: string[],
        args: TArgs,
      ): Promise<TData> => {
        if (script === RECOVER_EXPIRED_LEASES_SCRIPT) {
          return new Promise<TData>(() => {});
        }
        return origEval(script, keys, args);
      };

      const recTimedOut = await recoverExpiredProgressLeases({
        redisOverride: redis,
        nowMs: t0 + PROGRESS_LEASE_TTL_MS + 10,
        timeoutMs: 20,
      });
      assert.equal(recTimedOut.ok, false);
      assert.equal(isRedisTimeoutError(new Error(recTimedOut.error ?? "")), true);
      assert.equal(redis.lists.has(`${PROGRESS_PROC_KEY_PREFIX}b-timeout-18`), true);
      assert.equal(redis.zsets.get(PROGRESS_LEASES_KEY)?.has("b-timeout-18"), true);

      // Sem timeout, recuperação e requeue voltam a funcionar normalmente
      redis.eval = origEval;
      const recOk = await recoverExpiredProgressLeases({
        redisOverride: redis,
        nowMs: t0 + PROGRESS_LEASE_TTL_MS + 20,
      });
      assert.equal(recOk.ok, true);
      assert.equal(recOk.recoveredItems, 1);
      assert.equal(redis.sets.get(PROGRESS_DIRTY_SET_KEY)?.has("u18|ep1"), true);
    } finally {
      redis.eval = origEval;
      console.warn = origWarn;
      console.error = origErr;
    }
  });

  it("19. Produção sem ambas as variáveis Redis: dreno e /api/cron/drain-progress falham explicitamente (sem falso 200 nem fallback em memória)", async () => {
    const origErr = console.error;
    console.error = () => {};
    try {
      for (const envCase of [
        {
          NODE_ENV: "production",
          VERCEL_ENV: undefined,
          UPSTASH_REDIS_REST_URL: undefined,
          UPSTASH_REDIS_REST_TOKEN: undefined,
          HIKARI_PROGRESS_REQUIRE_REDIS: undefined,
          CRON_SECRET: "cron-test-secret",
        },
        {
          NODE_ENV: "development",
          VERCEL_ENV: "production",
          UPSTASH_REDIS_REST_URL: undefined,
          UPSTASH_REDIS_REST_TOKEN: undefined,
          HIKARI_PROGRESS_REQUIRE_REDIS: undefined,
          CRON_SECRET: "cron-test-secret",
        },
      ]) {
        await withTempEnv(envCase, async () => {
          await assert.rejects(
            () => drainProgressFromQueue(500),
            (err: unknown) => err instanceof ProgressRedisUnavailableError,
          );

          await assert.rejects(
            () => recoverExpiredProgressLeases(),
            (err: unknown) => err instanceof ProgressRedisUnavailableError,
          );

          const cronRes = await handleDrainProgressRequest(
            new Request("http://localhost/api/cron/drain-progress", {
              headers: { authorization: "Bearer cron-test-secret" },
            }),
          );
          assert.equal(cronRes.status, 503);
        });
      }
    } finally {
      console.error = origErr;
    }
  });

  it("20. Produção com configuração parcial de Redis não permite fallback em memória no dreno, ACK ou requeue", async () => {
    const origErr = console.error;
    console.error = () => {};
    try {
      for (const partialEnv of [
        {
          NODE_ENV: "production",
          UPSTASH_REDIS_REST_URL: "https://only-url.upstash.local",
          UPSTASH_REDIS_REST_TOKEN: undefined,
          CRON_SECRET: "cron-test-secret",
        },
        {
          NODE_ENV: "production",
          UPSTASH_REDIS_REST_URL: undefined,
          UPSTASH_REDIS_REST_TOKEN: "only-token",
          CRON_SECRET: "cron-test-secret",
        },
      ]) {
        await withTempEnv(partialEnv, async () => {
          await assert.rejects(
            () => drainProgressFromQueue(500),
            (err: unknown) => err instanceof ProgressRedisUnavailableError,
          );
          await assert.rejects(
            () => ackDrainedProgress("b-partial-1"),
            (err: unknown) => err instanceof ProgressRedisUnavailableError,
          );
          await assert.rejects(
            () => requeueProgressItems([{ userKey: "u1", episodeId: "ep1" }], "b-partial-1"),
            (err: unknown) => err instanceof ProgressRedisUnavailableError,
          );

          const cronRes = await handleDrainProgressRequest(
            new Request("http://localhost/api/cron/drain-progress", {
              headers: { authorization: "Bearer cron-test-secret" },
            }),
          );
          assert.equal(cronRes.status, 503);
        });
      }
    } finally {
      console.error = origErr;
    }
  });

  it("21. Redis configurado porém indisponível/timeout no dreno retorna erro HTTP apropriado no cron (503/504)", async () => {
    const origErr = console.error;
    const origWarn = console.warn;
    console.warn = () => {};
    console.error = () => {};
    try {
      await withTempEnv(
        {
          NODE_ENV: "production",
          UPSTASH_REDIS_REST_URL: "https://isolated-upstash.test",
          UPSTASH_REDIS_REST_TOKEN: "isolated-token",
          CRON_SECRET: "cron-test-secret",
        },
        async () => {
          await withMockedGlobalFetch(
            (async () =>
              new Response(JSON.stringify({ error: "ERR upstash unavailable" }), {
                status: 500,
                headers: { "Content-Type": "application/json" },
              })) as typeof globalThis.fetch,
            async () => {
              const res = await handleDrainProgressRequest(
                new Request("http://localhost/api/cron/drain-progress", {
                  headers: { authorization: "Bearer cron-test-secret" },
                }),
              );
              assert.equal(res.status, 500);
            },
          );

          const timeoutRes = await handleDrainProgressRequest(
            new Request("http://localhost/api/cron/drain-progress", {
              headers: { authorization: "Bearer cron-test-secret" },
            }),
            {
              drainProgressFromQueue: async () => {
                throw new Error("Redis timeout");
              },
            },
          );
          assert.equal(timeoutRes.status, 504);
        },
      );
    } finally {
      console.warn = origWarn;
      console.error = origErr;
    }
  });

  it("22. ACK e Requeue em produção sem Redis não simulam conclusão e não tocam fila em memória", async () => {
    // Semear cenário em desenvolvimento apenas para provar que a estrutura em memória não é tocada em produção
    await withTempEnv(
      {
        NODE_ENV: "development",
        VERCEL_ENV: undefined,
        UPSTASH_REDIS_REST_URL: undefined,
        UPSTASH_REDIS_REST_TOKEN: undefined,
        HIKARI_PROGRESS_REQUIRE_REDIS: undefined,
      },
      async () => {
        await recordProgressInRedis({
          userKey: "u-mem-guard",
          episodeId: "ep1",
          position: 100,
          duration: 1200,
          event: "interval",
        });
        const memDrained = await drainProgressFromQueue(100, {
          batchId: "b-mem-guard",
        });
        assert.equal(memDrained.items.length, 1);
      },
    );

    // Em produção sem Redis, ACK e Requeue DEVEM falhar e NÃO concluir nem manipular memória
    await withTempEnv(
      {
        NODE_ENV: "production",
        VERCEL_ENV: undefined,
        UPSTASH_REDIS_REST_URL: undefined,
        UPSTASH_REDIS_REST_TOKEN: undefined,
        HIKARI_PROGRESS_REQUIRE_REDIS: undefined,
      },
      async () => {
        await assert.rejects(
          () => ackDrainedProgress("b-mem-guard"),
          (err: unknown) => err instanceof ProgressRedisUnavailableError,
        );
        await assert.rejects(
          () => requeueProgressItems([{ userKey: "u-mem-guard", episodeId: "ep1" }], "b-mem-guard"),
          (err: unknown) => err instanceof ProgressRedisUnavailableError,
        );
        await assert.rejects(
          () => requeueProgressItems([{ userKey: "u-mem-guard-2", episodeId: "ep2" }]),
          (err: unknown) => err instanceof ProgressRedisUnavailableError,
        );
      },
    );

    // Em desenvolvimento o lote em memória continua intacto (não foi confirmado nem descartado pela tentativa em produção)
    await withTempEnv(
      {
        NODE_ENV: "development",
        VERCEL_ENV: undefined,
        UPSTASH_REDIS_REST_URL: undefined,
        UPSTASH_REDIS_REST_TOKEN: undefined,
        HIKARI_PROGRESS_REQUIRE_REDIS: undefined,
      },
      async () => {
        const devAck = await ackDrainedProgress("b-mem-guard");
        assert.equal(devAck.acked, true);
      },
    );
  });

  it("23. Desenvolvimento sem Redis obrigatório preserva dreno, ACK e requeue em memória", async () => {
    await withTempEnv(
      {
        NODE_ENV: "development",
        VERCEL_ENV: undefined,
        UPSTASH_REDIS_REST_URL: undefined,
        UPSTASH_REDIS_REST_TOKEN: undefined,
        HIKARI_PROGRESS_REQUIRE_REDIS: undefined,
      },
      async () => {
        const rec = await recordProgressInRedis({
          userKey: "u-dev-flow",
          episodeId: "ep1",
          position: 222,
          duration: 1400,
          event: "pause",
        });
        assert.equal(rec.accepted, true);
        assert.equal(rec.storage, "memory");

        const drained = await drainProgressFromQueue(500, {
          batchId: "b-dev-1",
        });
        assert.equal(drained.items.length, 1);
        assert.equal(drained.items[0].position, 222);

        const reqRes = await requeueProgressItems(
          drained.items.map((i) => ({ userKey: i.userKey, episodeId: i.episodeId })),
          "b-dev-1",
        );
        assert.equal(reqRes.requeued, true);

        const drainedAgain = await drainProgressFromQueue(500, {
          batchId: "b-dev-2",
        });
        assert.equal(drainedAgain.items.length, 1);

        const ackRes = await ackDrainedProgress("b-dev-2");
        assert.equal(ackRes.acked, true);
      },
    );
  });
});

async function createPgliteProgressSql(): Promise<{ pg: PGlite; sql: Sql }> {
  const pg = new PGlite();
  const migrationSql = readFileSync(
    resolve(process.cwd(), "migrations/0035_progress.sql"),
    "utf8",
  );
  await pg.exec(migrationSql);

  const run = async <T>(text: string, params: unknown[] = []): Promise<T[]> => {
    const res = await pg.query<T>(text, params);
    return res.rows;
  };

  const sql = (async <T = Record<string, unknown>>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<T[]> => {
    let text = strings[0];
    for (let i = 0; i < values.length; i += 1) {
      text += `$${i + 1}${strings[i + 1]}`;
    }
    return run<T>(text, values);
  }) as unknown as Sql;

  sql.query = <T = Record<string, unknown>>(text: string, params: unknown[] = []) =>
    run<T>(text, params);

  return { pg, sql };
}

describe("Etapa 2.2 — Persistência real PGLite (0035_progress.sql), eventos críticos e remapeamento seguro", () => {
  let redis: MockProgressRedis;

  beforeEach(() => {
    redis = new MockProgressRedis();
    resetInMemoryProgressQueueForTests();
  });

  it("24. Eventos críticos (pause, seek, hide) e troca de episódio não são descartados dentro de 5s; interval duplicado continua limitado", async () => {
    const t0 = redis.nowMs;

    // 1. Interval inicial aceito
    const r1 = await recordProgressInRedis(
      {
        userKey: "u-crit",
        episodeId: "ep-a",
        position: 100,
        duration: 1400,
        event: "interval",
        updated_at: new Date(t0).toISOString(),
      },
      { redisOverride: redis, nowMs: t0 },
    );
    assert.equal(r1.accepted, true);

    // 2. Interval <5s depois para o MESMO episódio -> bloqueado contra flood (HTTP 202)
    const r2 = await recordProgressInRedis(
      {
        userKey: "u-crit",
        episodeId: "ep-a",
        position: 102,
        duration: 1400,
        event: "interval",
        updated_at: new Date(t0 + 1000).toISOString(),
      },
      { redisOverride: redis, nowMs: t0 + 1000 },
    );
    assert.equal(r2.accepted, false);

    // 3. Troca de episódio dentro dos 5s (mesmo usuário, outro episódio) -> aceito!
    const rSwitch = await recordProgressInRedis(
      {
        userKey: "u-crit",
        episodeId: "ep-b",
        position: 5,
        duration: 1400,
        event: "interval",
        updated_at: new Date(t0 + 1200).toISOString(),
      },
      { redisOverride: redis, nowMs: t0 + 1200 },
    );
    assert.equal(rSwitch.accepted, true);

    // 4. Pause, seek e hide dentro de 5s no ep-a -> todos aceitos e último progresso preservado
    const rPause = await recordProgressInRedis(
      {
        userKey: "u-crit",
        episodeId: "ep-a",
        position: 145,
        duration: 1400,
        event: "pause",
        updated_at: new Date(t0 + 1500).toISOString(),
      },
      { redisOverride: redis, nowMs: t0 + 1500 },
    );
    assert.equal(rPause.accepted, true);

    const rSeek = await recordProgressInRedis(
      {
        userKey: "u-crit",
        episodeId: "ep-a",
        position: 320,
        duration: 1400,
        event: "seek",
        updated_at: new Date(t0 + 2000).toISOString(),
      },
      { redisOverride: redis, nowMs: t0 + 2000 },
    );
    assert.equal(rSeek.accepted, true);

    const rHide = await recordProgressInRedis(
      {
        userKey: "u-crit",
        episodeId: "ep-a",
        position: 325,
        duration: 1400,
        event: "hide",
        updated_at: new Date(t0 + 2500).toISOString(),
      },
      { redisOverride: redis, nowMs: t0 + 2500 },
    );
    assert.equal(rHide.accepted, true);

    const cachedA = await getProgressFromRedis("u-crit", "ep-a", { redisOverride: redis });
    assert.deepEqual(cachedA, { position: 325, duration: 1400 });

    const cachedB = await getProgressFromRedis("u-crit", "ep-b", { redisOverride: redis });
    assert.deepEqual(cachedB, { position: 5, duration: 1400 });

    // Interval logo após hide (<5s) continua throttled para não gerar flood
    const rPostHideInterval = await recordProgressInRedis(
      {
        userKey: "u-crit",
        episodeId: "ep-a",
        position: 326,
        duration: 1400,
        event: "interval",
        updated_at: new Date(t0 + 3000).toISOString(),
      },
      { redisOverride: redis, nowMs: t0 + 3000 },
    );
    assert.equal(rPostHideInterval.accepted, false);

    // Também valida o fallback em memória com a mesma regra
    await withTempEnv(
      {
        NODE_ENV: "development",
        UPSTASH_REDIS_REST_URL: undefined,
        UPSTASH_REDIS_REST_TOKEN: undefined,
        HIKARI_PROGRESS_REQUIRE_REDIS: undefined,
      },
      async () => {
        const m1 = await recordProgressInRedis(
          {
            userKey: "u-mem",
            episodeId: "ep-1",
            position: 10,
            duration: 1000,
            event: "interval",
          },
          { redisOverride: null, nowMs: t0 },
        );
        const m2 = await recordProgressInRedis(
          {
            userKey: "u-mem",
            episodeId: "ep-1",
            position: 12,
            duration: 1000,
            event: "interval",
          },
          { redisOverride: null, nowMs: t0 + 1000 },
        );
        const mHide = await recordProgressInRedis(
          {
            userKey: "u-mem",
            episodeId: "ep-1",
            position: 55,
            duration: 1000,
            event: "hide",
          },
          { redisOverride: null, nowMs: t0 + 1500 },
        );
        const mSwitch = await recordProgressInRedis(
          {
            userKey: "u-mem",
            episodeId: "ep-2",
            position: 20,
            duration: 1000,
            event: "interval",
          },
          { redisOverride: null, nowMs: t0 + 1800 },
        );
        assert.equal(m1.accepted, true);
        assert.equal(m2.accepted, false);
        assert.equal(mHide.accepted, true);
        assert.equal(mSwitch.accepted, true);
      },
    );
  });

  it("25. Integração real PGLite (0035_progress.sql): deduplica fila, persiste UPSERT, rejeita evento antigo fora de ordem e valida métricas", async () => {
    const { pg, sql } = await createPgliteProgressSql();
    try {
      const tNew = "2026-12-01T12:00:10.000Z";
      const tOld = "2026-12-01T12:00:02.000Z";

      // Duplicados no mesmo (userKey, episodeId): prog:dirty mantém 1 entrada e hash mantém o mais novo
      await recordProgressInRedis(
        {
          userKey: "u-pg-1",
          episodeId: "ep-1",
          position: 200,
          duration: 1400,
          event: "interval",
          updated_at: "2026-12-01T12:00:05.000Z",
        },
        { redisOverride: redis, nowMs: redis.nowMs },
      );
      await recordProgressInRedis(
        {
          userKey: "u-pg-1",
          episodeId: "ep-1",
          position: 480,
          duration: 1400,
          event: "hide",
          updated_at: tNew,
        },
        { redisOverride: redis, nowMs: redis.nowMs + 1000 },
      );
      assert.equal(redis.sets.get(PROGRESS_DIRTY_SET_KEY)?.size, 1);

      // Adiciona uma entrada malformada no set para verificar métrica malformedEntries
      redis.sets.get(PROGRESS_DIRTY_SET_KEY)?.add("entrada-sem-pipe");

      const origWarn = console.warn;
      console.warn = () => {};
      try {
        const res1 = await handleDrainProgressRequest(
          new Request("http://localhost/api/cron/drain-progress"),
          {
            verifyCronSecret: () => true,
            getSql: async () => sql,
            drainProgressFromQueue: (lim) =>
              drainProgressFromQueue(lim, {
                redisOverride: redis,
                nowMs: redis.nowMs + 2000,
                batchId: "b-pg-1",
              }),
            ackDrainedProgress: (id) =>
              ackDrainedProgress(id, {
                redisOverride: redis,
                nowMs: redis.nowMs + 2500,
              }),
          },
        );

        assert.equal(res1.status, 200);
        const body1 = (await res1.json()) as {
          drained: number;
          processed: number;
          inserted: number;
          updated: number;
          skipped: number;
          success: boolean;
          acked: boolean;
          malformedEntries?: number;
        };
        assert.equal(body1.drained, 1);
        assert.equal(body1.processed, 1);
        assert.equal(body1.inserted, 1);
        assert.equal(body1.updated, 0);
        assert.equal(body1.skipped, 0);
        assert.equal(body1.success, true);
        assert.equal(body1.acked, true);
        assert.equal(body1.malformedEntries, 1);
      } finally {
        console.warn = origWarn;
      }

      // Simula chegada tardia (fora de ordem) de evento antigo enquanto hash ainda está no Redis:
      // proteção no Redis recusa sobrescrever o progresso mais recente
      const staleRedisWrite = await recordProgressInRedis(
        {
          userKey: "u-pg-1",
          episodeId: "ep-1",
          position: 95,
          duration: 1400,
          event: "seek",
          updated_at: tOld,
        },
        { redisOverride: redis, nowMs: redis.nowMs + 10_000 },
      );
      assert.equal(staleRedisWrite.accepted, false);

      // Mesmo se o hash tiver expirado no Redis e o evento antigo chegar ao Postgres,
      // a cláusula WHERE updated_at < EXCLUDED.updated_at impede regressão e contabiliza skipped: 1
      redis.hashes.delete("prog:u-pg-1:ep-1");
      await recordProgressInRedis(
        {
          userKey: "u-pg-1",
          episodeId: "ep-1",
          position: 95,
          duration: 1400,
          event: "seek",
          updated_at: tOld,
        },
        { redisOverride: redis, nowMs: redis.nowMs + 10_500 },
      );

      const res2 = await handleDrainProgressRequest(
        new Request("http://localhost/api/cron/drain-progress"),
        {
          verifyCronSecret: () => true,
          getSql: async () => sql,
          drainProgressFromQueue: (lim) =>
            drainProgressFromQueue(lim, {
              redisOverride: redis,
              nowMs: redis.nowMs + 11_000,
              batchId: "b-pg-2",
            }),
          ackDrainedProgress: (id) =>
            ackDrainedProgress(id, {
              redisOverride: redis,
              nowMs: redis.nowMs + 11_500,
            }),
        },
      );
      assert.equal(res2.status, 200);
      const body2 = (await res2.json()) as {
        drained: number;
        processed: number;
        inserted: number;
        updated: number;
        skipped: number;
      };
      assert.equal(body2.drained, 1);
      assert.equal(body2.processed, 1);
      assert.equal(body2.inserted, 0);
      assert.equal(body2.updated, 0);
      assert.equal(body2.skipped, 1);

      // O registro real em Postgres deve permanecer em 480s (tNew), protegido pela cláusula WHERE updated_at < EXCLUDED.updated_at
      const rows = await sql<{
        user_key: string;
        episode_id: string;
        position: number;
        duration: number;
        updated_at: string;
      }>`
        SELECT "user_key", "episode_id", "position", "duration", "updated_at"::text
        FROM "progress"
        WHERE "user_key" = 'u-pg-1' AND "episode_id" = 'ep-1'
      `;
      assert.equal(rows.length, 1);
      assert.equal(rows[0].position, 480);
      assert.equal(rows[0].duration, 1400);
      assert.equal(new Date(rows[0].updated_at).toISOString(), tNew);
    } finally {
      await pg.close();
    }
  });

  it("26. Integração real PGLite: falha de banco realiza requeue e falha de ACK recupera lote via lease sem perda nem regressão", async () => {
    const { pg, sql } = await createPgliteProgressSql();
    const origErr = console.error;
    const origWarn = console.warn;
    console.error = () => {};
    console.warn = () => {};

    try {
      const t1 = redis.nowMs;
      await recordProgressInRedis(
        {
          userKey: "u-rec",
          episodeId: "ep-rec",
          position: 610,
          duration: 1500,
          event: "pause",
          updated_at: new Date(t1).toISOString(),
        },
        { redisOverride: redis, nowMs: t1 },
      );

      // A. Falha simulada na camada SQL -> cron devolve 500 e faz requeue para prog:dirty
      const failSqlRes = await handleDrainProgressRequest(
        new Request("http://localhost/api/cron/drain-progress"),
        {
          verifyCronSecret: () => true,
          getSql: async () => {
            throw new Error("Simulated Neon temporary outage");
          },
          drainProgressFromQueue: (lim) =>
            drainProgressFromQueue(lim, {
              redisOverride: redis,
              nowMs: t1 + 100,
              batchId: "b-pg-fail",
            }),
          requeueProgressItems: (items, id) =>
            requeueProgressItems(items, id, {
              redisOverride: redis,
              nowMs: t1 + 200,
            }),
        },
      );
      assert.equal(failSqlRes.status, 500);
      assert.equal(redis.sets.get(PROGRESS_DIRTY_SET_KEY)?.has("u-rec|ep-rec"), true);

      // B. Banco volta, grava no PGLite, mas ACK falha no Redis -> HTTP 200 com acked: false e lote preservado para lease recovery
      const ackFailRes = await handleDrainProgressRequest(
        new Request("http://localhost/api/cron/drain-progress"),
        {
          verifyCronSecret: () => true,
          getSql: async () => sql,
          drainProgressFromQueue: (lim) =>
            drainProgressFromQueue(lim, {
              redisOverride: redis,
              nowMs: t1 + 1000,
              batchId: "b-pg-ack-fail",
            }),
          ackDrainedProgress: async () => ({
            acked: false,
            reason: "redis_error",
          }),
        },
      );
      assert.equal(ackFailRes.status, 200);
      const ackFailBody = (await ackFailRes.json()) as {
        drained: number;
        acked: boolean;
        ackReason?: string;
      };
      assert.equal(ackFailBody.drained, 1);
      assert.equal(ackFailBody.acked, false);
      assert.equal(ackFailBody.ackReason, "redis_error");
      assert.equal(redis.lists.has(`${PROGRESS_PROC_KEY_PREFIX}b-pg-ack-fail`), true);
      assert.equal(redis.zsets.get(PROGRESS_LEASES_KEY)?.has("b-pg-ack-fail"), true);

      // C. Lease expira -> próxima drenagem recupera b-pg-ack-fail e reexecuta UPSERT idempotente no PGLite com ACK ok
      const afterLease = t1 + 1000 + PROGRESS_LEASE_TTL_MS + 1;
      const recoveryRes = await handleDrainProgressRequest(
        new Request("http://localhost/api/cron/drain-progress"),
        {
          verifyCronSecret: () => true,
          getSql: async () => sql,
          drainProgressFromQueue: (lim) =>
            drainProgressFromQueue(lim, {
              redisOverride: redis,
              nowMs: afterLease,
              batchId: "b-pg-recovered",
            }),
          ackDrainedProgress: (id) =>
            ackDrainedProgress(id, {
              redisOverride: redis,
              nowMs: afterLease + 50,
            }),
        },
      );
      assert.equal(recoveryRes.status, 200);
      const recBody = (await recoveryRes.json()) as { drained: number; acked: boolean };
      assert.equal(recBody.drained, 1);
      assert.equal(recBody.acked, true);
      assert.equal(redis.lists.has(`${PROGRESS_PROC_KEY_PREFIX}b-pg-ack-fail`), false);
      assert.equal(redis.lists.has(`${PROGRESS_PROC_KEY_PREFIX}b-pg-recovered`), false);

      const persisted = await sql<{ position: number; duration: number }>`
        SELECT "position", "duration"
        FROM "progress"
        WHERE "user_key" = 'u-rec' AND "episode_id" = 'ep-rec'
      `;
      assert.deepEqual(persisted, [{ position: 610, duration: 1500 }]);
    } finally {
      console.error = origErr;
      console.warn = origWarn;
      await pg.close();
    }
  });

  it("27. Remapeamento seguro em PGLite preserva maior progresso/data na colisão e não perde oldEpId se gravação falhar", async () => {
    const { pg, sql } = await createPgliteProgressSql();
    try {
      const olderTs = "2026-11-20T10:00:00.000Z";
      const newerTs = "2026-11-25T15:30:00.000Z";

      // Caso 1: colisão onde oldEpId tem posição maior (950s) porém timestamp mais antigo,
      // e newEpId tem posição menor (300s) porém timestamp mais recente (ou vice-versa).
      await sql`
        INSERT INTO "progress" ("user_key", "episode_id", "position", "duration", "updated_at")
        VALUES
          ('u-map', 'ep-old', 950, 1400, ${olderTs}::timestamptz),
          ('u-map', 'ep-new', 300, 1440, ${newerTs}::timestamptz)
      `;

      await remapSimpleProgressEpisodeIds(sql, [{ oldEpId: "ep-old", newEpId: "ep-new" }]);

      const afterMerge = await sql<{
        episode_id: string;
        position: number;
        duration: number;
        updated_at: string;
      }>`
        SELECT "episode_id", "position", "duration", "updated_at"::text
        FROM "progress"
        WHERE "user_key" = 'u-map'
      `;
      assert.equal(afterMerge.length, 1);
      assert.equal(afterMerge[0].episode_id, "ep-new");
      assert.equal(afterMerge[0].position, 950);
      assert.equal(afterMerge[0].duration, 1440);
      assert.equal(new Date(afterMerge[0].updated_at).toISOString(), newerTs);

      // Caso 2: simula falha na etapa de UPSERT -> oldEpId NÃO pode ter sido removido antes
      await sql`
        INSERT INTO "progress" ("user_key", "episode_id", "position", "duration", "updated_at")
        VALUES ('u-fail-map', 'ep-old-2', 410, 1200, ${olderTs}::timestamptz)
      `;

      const failingWriteSql = (async (
        strings: TemplateStringsArray,
        ...values: unknown[]
      ) => {
        const text = strings.join("?");
        if (text.includes('INSERT INTO "progress"')) {
          throw new Error("Simulated UPSERT failure");
        }
        return sql(strings, ...values);
      }) as unknown as Sql;
      failingWriteSql.query = sql.query;

      await assert.rejects(() =>
        remapSimpleProgressEpisodeIds(failingWriteSql, [
          { oldEpId: "ep-old-2", newEpId: "ep-new-2" },
        ]),
      );

      const intact = await sql<{ episode_id: string; position: number }>`
        SELECT "episode_id", "position"
        FROM "progress"
        WHERE "user_key" = 'u-fail-map'
      `;
      assert.deepEqual(intact, [{ episode_id: "ep-old-2", position: 410 }]);
    } finally {
      await pg.close();
    }
  });

  it("28. verifyCleanupCronSecret falha fechado em NODE_ENV=production e VERCEL_ENV=production sem CRON_SECRET", async () => {
    await withTempEnv(
      { NODE_ENV: "development", VERCEL_ENV: "production", CRON_SECRET: undefined },
      async () => {
        assert.equal(
          verifyCleanupCronSecret(
            new Request("http://localhost/api/cron/cleanup-progress"),
          ),
          false,
        );
      },
    );
    await withTempEnv(
      { NODE_ENV: "production", VERCEL_ENV: undefined, CRON_SECRET: "cleanup-secret" },
      async () => {
        assert.equal(
          verifyCleanupCronSecret(
            new Request("http://localhost/api/cron/cleanup-progress", {
              headers: { authorization: "Bearer cleanup-secret" },
            }),
          ),
          true,
        );
      },
    );
  });

  it("29. Métricas precisas do dreno no Neon (PGLite): fila vazia, inserções novas, atualizações e ACK não confirmado", async () => {
    const { pg, sql } = await createPgliteProgressSql();
    const origWarn = console.warn;
    console.warn = () => {};

    try {
      const t0 = redis.nowMs;

      // 1. Fila vazia
      const emptyRes = await handleDrainProgressRequest(
        new Request("http://localhost/api/cron/drain-progress"),
        {
          verifyCronSecret: () => true,
          getSql: async () => sql,
          drainProgressFromQueue: (lim) =>
            drainProgressFromQueue(lim, { redisOverride: redis, nowMs: t0, batchId: "b-empty" }),
        },
      );
      assert.equal(emptyRes.status, 200);
      const emptyJson = (await emptyRes.json()) as Record<string, unknown>;
      assert.deepEqual(emptyJson, {
        drained: 0,
        processed: 0,
        inserted: 0,
        updated: 0,
        skipped: 0,
        success: true,
      });

      // 2. Inserções novas (2 novos registros)
      await recordProgressInRedis(
        {
          userKey: "u-m1",
          episodeId: "ep-1",
          position: 100,
          duration: 1400,
          event: "interval",
          updated_at: new Date(t0).toISOString(),
        },
        { redisOverride: redis, nowMs: t0 },
      );
      await recordProgressInRedis(
        {
          userKey: "u-m2",
          episodeId: "ep-2",
          position: 200,
          duration: 1400,
          event: "pause",
          updated_at: new Date(t0).toISOString(),
        },
        { redisOverride: redis, nowMs: t0 },
      );

      const insRes = await handleDrainProgressRequest(
        new Request("http://localhost/api/cron/drain-progress"),
        {
          verifyCronSecret: () => true,
          getSql: async () => sql,
          drainProgressFromQueue: (lim) =>
            drainProgressFromQueue(lim, { redisOverride: redis, nowMs: t0 + 100, batchId: "b-ins" }),
          ackDrainedProgress: (id) =>
            ackDrainedProgress(id, { redisOverride: redis, nowMs: t0 + 200 }),
        },
      );
      assert.equal(insRes.status, 200);
      const insJson = (await insRes.json()) as Record<string, unknown>;
      assert.deepEqual(insJson, {
        drained: 2,
        processed: 2,
        inserted: 2,
        updated: 0,
        skipped: 0,
        success: true,
        acked: true,
      });

      // 3. Lote misto: 2 atualizações (u-m1, u-m2) + 1 inserção nova (u-m3)
      await recordProgressInRedis(
        {
          userKey: "u-m1",
          episodeId: "ep-1",
          position: 350,
          duration: 1400,
          event: "seek",
          updated_at: new Date(t0 + 6000).toISOString(),
        },
        { redisOverride: redis, nowMs: t0 + 6000 },
      );
      await recordProgressInRedis(
        {
          userKey: "u-m2",
          episodeId: "ep-2",
          position: 420,
          duration: 1400,
          event: "hide",
          updated_at: new Date(t0 + 6000).toISOString(),
        },
        { redisOverride: redis, nowMs: t0 + 6000 },
      );
      await recordProgressInRedis(
        {
          userKey: "u-m3",
          episodeId: "ep-3",
          position: 50,
          duration: 1400,
          event: "interval",
          updated_at: new Date(t0 + 6000).toISOString(),
        },
        { redisOverride: redis, nowMs: t0 + 6000 },
      );

      const mixRes = await handleDrainProgressRequest(
        new Request("http://localhost/api/cron/drain-progress"),
        {
          verifyCronSecret: () => true,
          getSql: async () => sql,
          drainProgressFromQueue: (lim) =>
            drainProgressFromQueue(lim, { redisOverride: redis, nowMs: t0 + 6100, batchId: "b-mix" }),
          ackDrainedProgress: (id) =>
            ackDrainedProgress(id, { redisOverride: redis, nowMs: t0 + 6200 }),
        },
      );
      assert.equal(mixRes.status, 200);
      const mixJson = (await mixRes.json()) as Record<string, unknown>;
      assert.deepEqual(mixJson, {
        drained: 3,
        processed: 3,
        inserted: 1,
        updated: 2,
        skipped: 0,
        success: true,
        acked: true,
      });

      // 4. Atualização pura com ACK não confirmado (acked: false, ackReason)
      await recordProgressInRedis(
        {
          userKey: "u-m1",
          episodeId: "ep-1",
          position: 510,
          duration: 1400,
          event: "pause",
          updated_at: new Date(t0 + 12_000).toISOString(),
        },
        { redisOverride: redis, nowMs: t0 + 12_000 },
      );

      const unackedRes = await handleDrainProgressRequest(
        new Request("http://localhost/api/cron/drain-progress"),
        {
          verifyCronSecret: () => true,
          getSql: async () => sql,
          drainProgressFromQueue: (lim) =>
            drainProgressFromQueue(lim, {
              redisOverride: redis,
              nowMs: t0 + 12_100,
              batchId: "b-unacked",
            }),
          ackDrainedProgress: async () => ({
            acked: false,
            reason: "redis_error",
          }),
        },
      );
      assert.equal(unackedRes.status, 200);
      const unackedJson = (await unackedRes.json()) as Record<string, unknown>;
      assert.deepEqual(unackedJson, {
        drained: 1,
        processed: 1,
        inserted: 0,
        updated: 1,
        skipped: 0,
        success: true,
        acked: false,
        ackReason: "redis_error",
      });
    } finally {
      console.warn = origWarn;
      await pg.close();
    }
  });

  it("30. Proteção contra evento fora de ordem (updated_at antigo) e paridade estrita entre Redis Lua e fallback em memória", async () => {
    // Confirma que o script Lua real verifica updated_at ANTES de SET NX/HSET/SADD
    const hgetIdx = RECORD_PROGRESS_SCRIPT.indexOf('HGET", KEYS[2], "updated_at"');
    const setIdx = RECORD_PROGRESS_SCRIPT.indexOf('SET", KEYS[1]');
    assert.ok(hgetIdx > -1 && setIdx > hgetIdx, "Lua deve validar updated_at antes de gravar rate limit");

    const t0 = redis.nowMs;
    const tNew = new Date(t0 + 10_000).toISOString();
    const tOld = new Date(t0 + 2_000).toISOString();
    const tEvenNewer = new Date(t0 + 11_000).toISOString();

    // A. Caminho Redis: grava progresso mais recente (pause)
    const rNew = await recordProgressInRedis(
      {
        userKey: "u-ooo",
        episodeId: "ep-1",
        position: 500,
        duration: 1400,
        event: "pause",
        updated_at: tNew,
      },
      { redisOverride: redis, nowMs: t0 + 10_000 },
    );
    assert.equal(rNew.accepted, true);

    // Eventos antigos (inclusive críticos hide/seek/pause e interval) NÃO sobrescrevem progresso mais novo
    for (const staleEvent of ["interval", "pause", "seek", "hide"] as const) {
      const rStale = await recordProgressInRedis(
        {
          userKey: "u-ooo",
          episodeId: "ep-1",
          position: 50,
          duration: 1400,
          event: staleEvent,
          updated_at: tOld,
        },
        { redisOverride: redis, nowMs: t0 + 10_500 },
      );
      assert.equal(rStale.accepted, false, `Evento antigo ${staleEvent} não pode sobrescrever Redis`);
    }

    const afterStaleRedis = await getProgressFromRedis("u-ooo", "ep-1", { redisOverride: redis });
    assert.deepEqual(afterStaleRedis, { position: 500, duration: 1400 });

    // Evento crítico mais recente dentro dos 5s ainda é aceito e registrado em prog:dirty
    const rHideNewer = await recordProgressInRedis(
      {
        userKey: "u-ooo",
        episodeId: "ep-1",
        position: 540,
        duration: 1400,
        event: "hide",
        updated_at: tEvenNewer,
      },
      { redisOverride: redis, nowMs: t0 + 11_000 },
    );
    assert.equal(rHideNewer.accepted, true);
    assert.equal(redis.sets.get(PROGRESS_DIRTY_SET_KEY)?.has("u-ooo|ep-1"), true);
    assert.deepEqual(await getProgressFromRedis("u-ooo", "ep-1", { redisOverride: redis }), {
      position: 540,
      duration: 1400,
    });

    // B. Fallback em memória reproduz exatamente a mesma regra
    await withTempEnv(
      {
        NODE_ENV: "development",
        UPSTASH_REDIS_REST_URL: undefined,
        UPSTASH_REDIS_REST_TOKEN: undefined,
        HIKARI_PROGRESS_REQUIRE_REDIS: undefined,
      },
      async () => {
        const mNew = await recordProgressInRedis(
          {
            userKey: "u-ooo-mem",
            episodeId: "ep-1",
            position: 600,
            duration: 1400,
            event: "pause",
            updated_at: tNew,
          },
          { redisOverride: null, nowMs: t0 + 10_000 },
        );
        assert.equal(mNew.accepted, true);

        const mStale = await recordProgressInRedis(
          {
            userKey: "u-ooo-mem",
            episodeId: "ep-1",
            position: 100,
            duration: 1400,
            event: "seek",
            updated_at: tOld,
          },
          { redisOverride: null, nowMs: t0 + 10_500 },
        );
        assert.equal(mStale.accepted, false);

        // Evento antigo não pode ativar bloqueio de rate limit para um novo interval de outro episódio
        const mOtherEp = await recordProgressInRedis(
          {
            userKey: "u-ooo-mem",
            episodeId: "ep-2",
            position: 15,
            duration: 1400,
            event: "interval",
            updated_at: tEvenNewer,
          },
          { redisOverride: null, nowMs: t0 + 11_000 },
        );
        assert.equal(mOtherEp.accepted, true);

        assert.deepEqual(
          await getProgressFromRedis("u-ooo-mem", "ep-1", { redisOverride: null }),
          { position: 600, duration: 1400 },
        );
      },
    );
  });
});

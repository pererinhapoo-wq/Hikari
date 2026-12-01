import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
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
import { handleProgressPostRequest } from "@/routes/api/progress";
import type { getSql } from "@/lib/db";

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
      this.pruneIfExpired(rlKey);
      if (this.strings.has(rlKey)) {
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

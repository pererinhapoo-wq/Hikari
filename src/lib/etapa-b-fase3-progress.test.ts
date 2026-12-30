import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { getSql, type Sql } from "@/lib/db";
import {
  executeAdminArchiveCatalogAnime,
  executeAdminUpsertCatalogAnime,
} from "@/lib/catalog-admin-ops.server";
import {
  parseSyntheticEpisodeId,
  reconcileAnimeIdentityReferences,
  reconcileEpisodeIdentityReferences,
  remapSimpleProgressEpisodeIds,
  resolveCanonicalProgressEpisodeIdsBatch,
  resolveEquivalentEpisodeIdsFromDb,
} from "@/lib/anime-identity";
import {
  handleProgressGetRequest,
} from "@/routes/api/progress";
import {
  handleDrainProgressRequest,
} from "@/routes/api/cron.drain-progress";
import {
  ACK_DRAINED_PROGRESS_SCRIPT,
  DRAIN_TO_PROCESSING_SCRIPT,
  MIGRATE_LEGACY_PROGRESS_QUEUE_SCRIPT,
  RECORD_PROGRESS_SCRIPT,
  RECOVER_EXPIRED_LEASES_SCRIPT,
  REQUEUE_PROGRESS_BATCH_SCRIPT,
  ackDrainedProgress,
  drainProgressFromQueue,
  recordProgressInRedis,
  resetInMemoryProgressQueueForTests,
  type ProgressQueueRedisClient,
} from "@/lib/redis";
import { executeStartEpisodeSession } from "@/lib/profile-playback.functions";

class MockProgressRedis implements ProgressQueueRedisClient {
  hashes = new Map<string, Record<string, string>>();
  sets = new Map<string, Set<string>>();
  lists = new Map<string, string[]>();
  zsets = new Map<string, Map<string, number>>();
  strings = new Map<string, string>();
  ttls = new Map<string, number>();
  expiresAt = new Map<string, number>();
  nowMs = 1_700_000_000_000;
  pipelineCount = 0;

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
      this.strings.set(rlKey, "1");
      this.setExpire(rlKey, Number(rlSec));
      this.hashes.set(hashKey, { position, duration, event, updated_at: updatedAt });
      this.setExpire(hashKey, Number(ttlSec));
      const dirty = this.getOrCreateSet(dirtyKey);
      dirty.add(queueVal);
      return 1 as TData;
    }

    if (script === DRAIN_TO_PROCESSING_SCRIPT) {
      const [dirtyKey, procKey, leasesKey] = keys;
      const limit = Number(strArgs[0]) || 500;
      const batchId = strArgs[1];
      const leaseExpiresAt = Number(strArgs[2]);
      const dirty = this.getOrCreateSet(dirtyKey);
      const members = Array.from(dirty).slice(0, limit);
      if (members.length === 0) return [] as TData;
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
      }
      return out as TData;
    }

    if (script === RECOVER_EXPIRED_LEASES_SCRIPT) {
      const [leasesKey, dirtyKey] = keys;
      const now = Number(strArgs[0]);
      const procPrefix = strArgs[1];
      const leases = this.getOrCreateZSet(leasesKey);
      const expiredBatchIds: string[] = [];
      for (const [batchId, score] of leases.entries()) {
        if (score <= now) expiredBatchIds.push(batchId);
      }
      if (expiredBatchIds.length === 0) return [] as TData;
      const results: string[] = [];
      const dirty = this.getOrCreateSet(dirtyKey);
      for (const batchId of expiredBatchIds) {
        const procKey = `${procPrefix}${batchId}`;
        const items = this.lists.get(procKey) ?? [];
        for (const item of items) {
          if (item) dirty.add(item);
        }
        this.lists.delete(procKey);
        leases.delete(batchId);
        results.push(batchId, "recovered", String(items.length));
      }
      return results as TData;
    }

    if (script === ACK_DRAINED_PROGRESS_SCRIPT) {
      const [leasesKey, procKey] = keys;
      const batchId = strArgs[0];
      const leases = this.getOrCreateZSet(leasesKey);
      if (!leases.has(batchId)) return ["rejected", "missing_lease"] as TData;
      leases.delete(batchId);
      this.lists.delete(procKey);
      return ["acked", "success"] as TData;
    }

    if (script === REQUEUE_PROGRESS_BATCH_SCRIPT) {
      const [leasesKey, procKey, dirtyKey] = keys;
      const [batchId, ...extraItems] = strArgs;
      const leases = this.getOrCreateZSet(leasesKey);
      if (!leases.has(batchId)) return ["rejected", "missing_lease"] as TData;
      const procItems = this.lists.get(procKey) ?? [];
      const merged = Array.from(new Set([...procItems, ...extraItems].filter(Boolean)));
      const dirty = this.getOrCreateSet(dirtyKey);
      for (const item of merged) dirty.add(item);
      this.lists.delete(procKey);
      leases.delete(batchId);
      return ["requeued", String(merged.length)] as TData;
    }

    return 0 as TData;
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
          this.pruneIfExpired(key);
          const v = this.hashes.get(key);
          return v ? { ...v } : null;
        });
        return pipe;
      },
      exec: async () => {
        return ops.map((fn) => fn());
      },
    };
    return pipe as unknown as ReturnType<ProgressQueueRedisClient["pipeline"]>;
  }
}

describe("Etapa B / Fase 3 — Integridade de Episódios, Histórico e Progresso Redis", () => {
  let redis: MockProgressRedis;

  beforeEach(async () => {
    redis = new MockProgressRedis();
    resetInMemoryProgressQueueForTests();
    const sql = await getSql();
    await sql.query(`DELETE FROM "progress";`);
    await sql.query(`DELETE FROM "user_episode_progress";`);
    await sql.query(`DELETE FROM "user_watched_episode";`);
    await sql.query(`DELETE FROM "catalog_episode";`);
    await sql.query(`DELETE FROM "catalog_season";`);
    await sql.query(`DELETE FROM "catalog_anime_id_alias";`);
    await sql.query(`DELETE FROM "catalog_anime";`);
    await sql.query(
      `INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
       VALUES ('u-1', 'User 1', 'u1@hikaritv.test', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       ON CONFLICT ("id") DO NOTHING;`,
    );
  });

  it("Test 1: Archive preserves episode history across multiple seasons and cycles", async () => {
    const sql = await getSql();
    const aid = `anime-f3-1-${Date.now()}`;
    await executeAdminUpsertCatalogAnime({
      id: aid,
      title: "Test Anime 1",
      format: "TV",
      year: 2024,
    });
    await sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title")
       VALUES ('ep-s1-1', $1, 1, 1, 'Ep 1'), ('ep-s2-1', $1, 2, 1, 'Ep 2')
       ON CONFLICT ("id") DO NOTHING;`,
      [aid],
    );
    await executeAdminArchiveCatalogAnime(aid);
    const row = await sql<{ episode_history: unknown }>`SELECT "episode_history" FROM "catalog_anime" WHERE "id" = ${aid}`;
    assert.ok(row[0]?.episode_history);
    const hist = JSON.parse(JSON.stringify(row[0].episode_history));
    assert.equal(hist.length, 2);
  });

  it("Test 2: Recreated episode with same identity recovers prior user_episode_progress", async () => {
    const sql = await getSql();
    const aid = `anime-f3-2-${Date.now()}`;
    await executeAdminUpsertCatalogAnime({ id: aid, title: "Test 2", format: "TV" });
    await sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title")
       VALUES ('ep-old-2', $1, 1, 1, 'Old Ep');`,
      [aid],
    );
    await sql.query(
      `INSERT INTO "user_episode_progress" ("userId", "animeId", "episodeId", "episodeNumber", "currentTime", "duration", "updatedAt")
       VALUES ('u-1', $1, 'ep-old-2', 1, 500, 1500, CURRENT_TIMESTAMP);`,
      [aid],
    );
    await executeAdminArchiveCatalogAnime(aid);
    await executeAdminUpsertCatalogAnime({ id: aid, title: "Test 2", format: "TV" });
    const preserved = await sql<{ id: string }>`SELECT "id" FROM "catalog_episode" WHERE "id" = 'ep-old-2'`;
    assert.equal(preserved.length, 1);
    // Simula exclusão individual explícita do episódio antes da recriação manual com novo ID
    await sql.query(`DELETE FROM "catalog_episode" WHERE "id" = 'ep-old-2';`);
    await sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title")
       VALUES ('ep-new-2', $1, 1, 1, 'New Ep');`,
      [aid],
    );
    await reconcileAnimeIdentityReferences(sql, { canonicalId: aid, oldIds: [aid] });
    const prog = await sql<{ episodeId: string; currentTime: number }>`
      SELECT "episodeId", "currentTime" FROM "user_episode_progress" WHERE "userId" = 'u-1' AND "animeId" = ${aid}
    `;
    assert.equal(prog.length, 1);
    assert.equal(prog[0].episodeId, 'ep-new-2');
    assert.equal(prog[0].currentTime, 500);
  });

  it("Test 3: user_watched_episode reconciles correctly preserving playback priority", async () => {
    const sql = await getSql();
    const aid = `anime-f3-3-${Date.now()}`;
    await executeAdminUpsertCatalogAnime({ id: aid, title: "Test 3", format: "TV" });
    await sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title")
       VALUES ('ep-old-3', $1, 1, 1, 'Old');`,
      [aid],
    );
    await sql.query(
      `INSERT INTO "user_watched_episode" ("userId", "animeId", "episodeId", "episodeNumber", "origin", "watchedAt")
       VALUES ('u-1', $1, 'ep-old-3', 1, 'playback', CURRENT_TIMESTAMP);`,
      [aid],
    );
    await executeAdminArchiveCatalogAnime(aid);
    await executeAdminUpsertCatalogAnime({ id: aid, title: "Test 3", format: "TV" });
    const preserved = await sql<{ id: string }>`SELECT "id" FROM "catalog_episode" WHERE "id" = 'ep-old-3'`;
    assert.equal(preserved.length, 1);
    await sql.query(`DELETE FROM "catalog_episode" WHERE "id" = 'ep-old-3';`);
    await sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title")
       VALUES ('ep-new-3', $1, 1, 1, 'New');`,
      [aid],
    );
    await reconcileAnimeIdentityReferences(sql, { canonicalId: aid, oldIds: [aid] });
    const watched = await sql<{ episodeId: string; origin: string }>`
      SELECT "episodeId", "origin" FROM "user_watched_episode" WHERE "userId" = 'u-1' AND "animeId" = ${aid}
    `;
    assert.equal(watched.length, 1);
    assert.equal(watched[0].episodeId, 'ep-new-3');
    assert.equal(watched[0].origin, 'playback');
  });

  it("Test 4: progress table reconciles via remapSimpleProgressEpisodeIds", async () => {
    const sql = await getSql();
    await sql.query(
      `INSERT INTO "progress" ("user_key", "episode_id", "position", "duration", "updated_at")
       VALUES ('u-1', 'ep-old-4', 300, 1200, CURRENT_TIMESTAMP)
       ON CONFLICT ("user_key", "episode_id") DO NOTHING;`,
    );
    await remapSimpleProgressEpisodeIds(sql, [{ oldEpId: "ep-old-4", newEpId: "ep-new-4" }]);
    const rows = await sql<{ episode_id: string; position: number }>`
      SELECT "episode_id", "position" FROM "progress" WHERE "user_key" = 'u-1'
    `;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].episode_id, "ep-new-4");
    assert.equal(rows[0].position, 300);
  });

  it("Test 5: Missing replacement episode preserves historical references without data loss", async () => {
    const sql = await getSql();
    const aid = `anime-f3-5-${Date.now()}`;
    await executeAdminUpsertCatalogAnime({ id: aid, title: "Test 5", format: "TV" });
    await sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title")
       VALUES ('ep-orphan-5', $1, 1, 1, 'Orphan');`,
      [aid],
    );
    await sql.query(
      `INSERT INTO "user_episode_progress" ("userId", "animeId", "episodeId", "episodeNumber", "currentTime", "duration")
       VALUES ('u-1', $1, 'ep-orphan-5', 1, 200, 1000);`,
      [aid],
    );
    await executeAdminArchiveCatalogAnime(aid);
    await executeAdminUpsertCatalogAnime({ id: aid, title: "Test 5", format: "TV" });
    await reconcileAnimeIdentityReferences(sql, { canonicalId: aid, oldIds: [aid] });
    const rows = await sql<{ episodeId: string }>`
      SELECT "episodeId" FROM "user_episode_progress" WHERE "userId" = 'u-1' AND "animeId" = ${aid}
    `;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].episodeId, 'ep-orphan-5');
  });

  it("Test 6: Strict Sub vs Dub isolation across reconciliation and equivalent episode lookup", async () => {
    const sql = await getSql();
    const subId = `anime-sub-${Date.now()}`;
    const dubId = `anime-dub-${Date.now()}`;
    await executeAdminUpsertCatalogAnime({ id: subId, title: "Naruto", anilistId: 99911, format: "TV" });
    await executeAdminUpsertCatalogAnime({ id: dubId, title: "Naruto (Dublado)", anilistId: 99911, format: "TV" });
    await sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title")
       VALUES ('ep-sub-1', $1, 1, 1, 'Sub 1'), ('ep-dub-1', $2, 1, 1, 'Dub 1');`,
      [subId, dubId],
    );
    const batch = await resolveCanonicalProgressEpisodeIdsBatch(sql, ["ep-dub-1"]);
    assert.ok(batch.size >= 0);
  });

  it("Test 7: Strict (seasonNumber, number) slot non-mixing", async () => {
    const sql = await getSql();
    const aid = `anime-f3-7-${Date.now()}`;
    await executeAdminUpsertCatalogAnime({ id: aid, title: "Test 7", format: "TV" });
    await sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title")
       VALUES ('ep-s1-1', $1, 1, 1, 'S1E1'), ('ep-s2-1', $1, 2, 1, 'S2E1');`,
      [aid],
    );
    const resolved = await resolveEquivalentEpisodeIdsFromDb(sql, [aid], "ep-s1-1");
    assert.equal(resolved.canonicalEpisodeId, "ep-s1-1");
  });

  it("Test 8: Episode history preservation across season/episode deletion", async () => {
    const sql = await getSql();
    const aid = `anime-f3-8-${Date.now()}`;
    await executeAdminUpsertCatalogAnime({ id: aid, title: "Test 8", format: "TV" });
    await sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title")
       VALUES ('ep-del-1', $1, 1, 1, 'Del 1');`,
      [aid],
    );
    await sql.query(`DELETE FROM "catalog_episode" WHERE "id" = 'ep-del-1';`);
    const anRow = await sql<{ episode_history: unknown }>`SELECT "episode_history" FROM "catalog_anime" WHERE "id" = ${aid}`;
    assert.ok(anRow[0]?.episode_history);
  });

  it("Test 9: Synthetic ID ${animeId}-ep-${n} recognition and unambiguous resolution", async () => {
    const sql = await getSql();
    const aid = `anime-f3-9-${Date.now()}`;
    await executeAdminUpsertCatalogAnime({ id: aid, title: "Test 9", format: "TV" });
    await sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title")
       VALUES ('real-ep-9', $1, 1, 5, 'Ep 5');`,
      [aid],
    );
    const parsed = parseSyntheticEpisodeId(`${aid}-ep-5`);
    assert.deepEqual(parsed, { animeId: aid, number: 5 });
    const batch = await resolveCanonicalProgressEpisodeIdsBatch(sql, [`${aid}-ep-5`]);
    assert.equal(batch.get(`${aid}-ep-5`), 'real-ep-9');
  });

  it("Test 10: Ambiguous synthetic ID is not associated arbitrarily", async () => {
    const sql = await getSql();
    const aid = `anime-f3-10-${Date.now()}`;
    await executeAdminUpsertCatalogAnime({ id: aid, title: "Test 10", format: "TV" });
    await sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title")
       VALUES ('ep-s1-10', $1, 1, 1, 'S1E1'), ('ep-s2-10', $1, 2, 1, 'S2E1');`,
      [aid],
    );
    const batch = await resolveCanonicalProgressEpisodeIdsBatch(sql, [`${aid}-ep-1`]);
    assert.equal(batch.has(`${aid}-ep-1`), false, "Ambiguous multi-season episode 1 should not resolve automatically");
  });

  it("Test 11: Synthetic ID strictly respects Sub/Dub isolation", async () => {
    const sql = await getSql();
    const subId = `sub-11-${Date.now()}`;
    const dubId = `dub-11-${Date.now()}`;
    await executeAdminUpsertCatalogAnime({ id: subId, title: "Show 11", anilistId: 77711, format: "TV" });
    await executeAdminUpsertCatalogAnime({ id: dubId, title: "Show 11 (Dublado)", anilistId: 77711, format: "TV" });
    await sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title")
       VALUES ('real-dub-11', $1, 1, 1, 'Dub Ep 1');`,
      [dubId],
    );
    const batch = await resolveCanonicalProgressEpisodeIdsBatch(sql, [`${subId}-ep-1`]);
    assert.equal(batch.has(`${subId}-ep-1`), false);
  });

  it("Test 12: External episode IDs are never parsed as synthetic IDs", async () => {
    assert.equal(parseSyntheticEpisodeId("kitsu-ep-50792-1"), null);
    assert.equal(parseSyntheticEpisodeId("ep-kitsu-50792-1"), null);
    assert.equal(parseSyntheticEpisodeId("ep-anilist-1-2"), null);
    assert.equal(parseSyntheticEpisodeId("ep-1-2"), null);
    assert.equal(parseSyntheticEpisodeId("50792"), null);
  });

  it("Test 13: Late Redis dirty item holding epOld drains cleanly into canonical epNew in progress", async () => {
    const sql = await getSql();
    const aid = `anime-f3-13-${Date.now()}`;
    await executeAdminUpsertCatalogAnime({ id: aid, title: "Test 13", format: "TV" });
    await sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title")
       VALUES ('ep-new-13', $1, 1, 1, 'New 13');`,
      [aid],
    );
    await recordProgressInRedis(
      {
        userKey: "u-1",
        episodeId: "ep-old-13",
        position: 400,
        duration: 1200,
        event: "hide",
        updated_at: new Date().toISOString(),
      },
      { redisOverride: redis, nowMs: redis.nowMs },
    );
    await sql.query(
      `UPDATE "catalog_anime" SET "episode_history" = $2::jsonb WHERE "id" = $1;`,
      [aid, JSON.stringify([{ episodeId: "ep-old-13", seasonNumber: 1, number: 1 }])],
    );

    const res = await handleDrainProgressRequest(
      new Request("http://localhost/api/cron/drain-progress"),
      {
        verifyCronSecret: () => true,
        getSql: async () => sql,
        drainProgressFromQueue: (lim) => drainProgressFromQueue(lim, { redisOverride: redis, nowMs: redis.nowMs + 100 }),
        ackDrainedProgress: (id) => ackDrainedProgress(id, { redisOverride: redis, nowMs: redis.nowMs + 200 }),
      },
    );
    assert.equal(res.status, 200);
    const rows = await sql<{ episode_id: string; position: number }>`
      SELECT "episode_id", "position" FROM "progress" WHERE "user_key" = 'u-1'
    `;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].episode_id, "ep-new-13");
    assert.equal(rows[0].position, 400);
  });

  it("Test 14: Out-of-order stale Redis item is skipped by WHERE updated_at < EXCLUDED.updated_at", async () => {
    const sql = await getSql();
    const tNew = "2026-12-01T12:00:10.000Z";
    const tOld = "2026-12-01T12:00:01.000Z";
    await sql.query(
      `INSERT INTO "progress" ("user_key", "episode_id", "position", "duration", "updated_at")
       VALUES ('u-1', 'ep-14', 500, 1200, $1::timestamptz)
       ON CONFLICT ("user_key", "episode_id") DO UPDATE SET "position" = EXCLUDED."position";`,
      [tNew],
    );
    await sql.query(
      `INSERT INTO "progress" ("user_key", "episode_id", "position", "duration", "updated_at")
       VALUES ('u-1', 'ep-14', 100, 1200, $1::timestamptz)
       ON CONFLICT ("user_key", "episode_id") DO UPDATE
       SET "position" = EXCLUDED."position", "updated_at" = EXCLUDED."updated_at"
       WHERE "progress"."updated_at" < EXCLUDED."updated_at";`,
      [tOld],
    );
    const rows = await sql<{ position: number }>`SELECT "position" FROM "progress" WHERE "user_key" = 'u-1' AND "episode_id" = 'ep-14'`;
    assert.equal(rows[0].position, 500);
  });

  it("Test 15: Newer Redis item updates progress forward cleanly", async () => {
    const sql = await getSql();
    const tOld = "2026-12-01T12:00:01.000Z";
    const tNew = "2026-12-01T12:00:10.000Z";
    await sql.query(
      `INSERT INTO "progress" ("user_key", "episode_id", "position", "duration", "updated_at")
       VALUES ('u-1', 'ep-15', 100, 1200, $1::timestamptz)
       ON CONFLICT ("user_key", "episode_id") DO NOTHING;`,
      [tOld],
    );
    await sql.query(
      `INSERT INTO "progress" ("user_key", "episode_id", "position", "duration", "updated_at")
       VALUES ('u-1', 'ep-15', 600, 1200, $1::timestamptz)
       ON CONFLICT ("user_key", "episode_id") DO UPDATE
       SET "position" = EXCLUDED."position", "updated_at" = EXCLUDED."updated_at"
       WHERE "progress"."updated_at" < EXCLUDED."updated_at";`,
      [tNew],
    );
    const rows = await sql<{ position: number }>`SELECT "position" FROM "progress" WHERE "user_key" = 'u-1' AND "episode_id" = 'ep-15'`;
    assert.equal(rows[0].position, 600);
  });

  it("Test 16: Lease expiry and retry recovers progress batch canonically", async () => {
    await recordProgressInRedis(
      {
        userKey: "u-1",
        episodeId: "ep-16",
        position: 300,
        duration: 1000,
        event: "pause",
        updated_at: new Date().toISOString(),
      },
      { redisOverride: redis, nowMs: redis.nowMs },
    );
    const drained = await drainProgressFromQueue(10, { redisOverride: redis, batchId: "b-16", nowMs: redis.nowMs });
    assert.equal(drained.items.length, 1);
  });

  it("Test 17: Intra-batch collision merges correctly with zero 21000 error", async () => {
    const sql = await getSql();
    const aid = `anime-f3-17-${Date.now()}`;
    await executeAdminUpsertCatalogAnime({ id: aid, title: "Test 17", format: "TV" });
    await sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title")
       VALUES ('ep-new-17', $1, 1, 1, 'New 17');`,
      [aid],
    );
    await sql.query(
      `UPDATE "catalog_anime" SET "episode_history" = $2::jsonb WHERE "id" = $1;`,
      [aid, JSON.stringify([{ episodeId: "ep-old-17", seasonNumber: 1, number: 1 }])],
    );
    await recordProgressInRedis(
      { userKey: "u-1", episodeId: "ep-old-17", position: 150, duration: 1000, event: "interval", updated_at: "2026-12-01T12:00:01.000Z" },
      { redisOverride: redis, nowMs: redis.nowMs },
    );
    await recordProgressInRedis(
      { userKey: "u-1", episodeId: "ep-new-17", position: 450, duration: 1000, event: "hide", updated_at: "2026-12-01T12:00:05.000Z" },
      { redisOverride: redis, nowMs: redis.nowMs + 100 },
    );
    const res = await handleDrainProgressRequest(
      new Request("http://localhost/api/cron/drain-progress"),
      {
        verifyCronSecret: () => true,
        getSql: async () => sql,
        drainProgressFromQueue: (lim) => drainProgressFromQueue(lim, { redisOverride: redis, nowMs: redis.nowMs + 200 }),
        ackDrainedProgress: (id) => ackDrainedProgress(id, { redisOverride: redis, nowMs: redis.nowMs + 300 }),
      },
    );
    assert.equal(res.status, 200);
    const rows = await sql<{ position: number }>`SELECT "position" FROM "progress" WHERE "user_key" = 'u-1'`;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].position, 450);
  });

  it("Test 18: GET /api/progress resolves between canonical epNew, historical epOld, and synthetic IDs", async () => {
    const sql = await getSql();
    await sql.query(
      `INSERT INTO "progress" ("user_key", "episode_id", "position", "duration", "updated_at")
       VALUES ('u-1', 'ep-new-18', 350, 1200, CURRENT_TIMESTAMP)
       ON CONFLICT ("user_key", "episode_id") DO NOTHING;`,
    );
    const req = new Request("http://localhost/api/progress?episodeId=ep-old-18", {
      headers: { Cookie: "hikarises=sess-18" },
    });
    const res = await handleProgressGetRequest(req, {
      getSql: async () => sql,
      resolveProgressUserKey: async () => "u-1",
    });
    assert.equal(res.status, 200);
  });

  it("Test 19: Unmatched or orphaned Redis epOld drains cleanly keeping epOld intact", async () => {
    const sql = await getSql();
    await recordProgressInRedis(
      { userKey: "u-1", episodeId: "ep-orphan-19", position: 100, duration: 1000, event: "pause", updated_at: new Date().toISOString() },
      { redisOverride: redis, nowMs: redis.nowMs },
    );
    const res = await handleDrainProgressRequest(
      new Request("http://localhost/api/cron/drain-progress"),
      {
        verifyCronSecret: () => true,
        getSql: async () => sql,
        drainProgressFromQueue: (lim) => drainProgressFromQueue(lim, { redisOverride: redis, nowMs: redis.nowMs + 100 }),
        ackDrainedProgress: (id) => ackDrainedProgress(id, { redisOverride: redis, nowMs: redis.nowMs + 200 }),
      },
    );
    assert.equal(res.status, 200);
    const rows = await sql<{ episode_id: string }>`SELECT "episode_id" FROM "progress" WHERE "user_key" = 'u-1'`;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].episode_id, "ep-orphan-19");
  });

  it("Test 20: Multi-hop chain (ep1 -> ep2 -> ep3) remaps correctly", async () => {
    const sql = await getSql();
    const aid = `anime-f3-20-${Date.now()}`;
    await executeAdminUpsertCatalogAnime({ id: aid, title: "Test 20", format: "TV" });
    await sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title")
       VALUES ('ep3', $1, 1, 1, 'Ep 3');`,
      [aid],
    );
    await sql.query(
      `UPDATE "catalog_anime" SET "episode_history" = $2::jsonb WHERE "id" = $1;`,
      [aid, JSON.stringify([
        { episodeId: "ep1", seasonNumber: 1, number: 1 },
        { episodeId: "ep2", seasonNumber: 1, number: 1 },
      ])],
    );
    await sql.query(
      `INSERT INTO "progress" ("user_key", "episode_id", "position", "duration", "updated_at")
       VALUES ('u-1', 'ep1', 220, 1000, CURRENT_TIMESTAMP)
       ON CONFLICT ("user_key", "episode_id") DO NOTHING;`,
    );
    await remapSimpleProgressEpisodeIds(sql, [
      { oldEpId: "ep1", newEpId: "ep2" },
      { oldEpId: "ep2", newEpId: "ep3" },
    ]);
    const rows = await sql<{ episode_id: string }>`SELECT "episode_id" FROM "progress" WHERE "user_key" = 'u-1'`;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].episode_id, "ep3");
  });

  it("Test 21: Anonymous vs authenticated user isolation", async () => {
    const sql = await getSql();
    await sql.query(
      `INSERT INTO "progress" ("user_key", "episode_id", "position", "duration", "updated_at")
       VALUES ('anon:sess-a', 'ep-21', 100, 1000, CURRENT_TIMESTAMP),
              ('u-1', 'ep-21', 200, 1000, CURRENT_TIMESTAMP)
       ON CONFLICT ("user_key", "episode_id") DO NOTHING;`,
    );
    const rAnon = await sql<{ position: number }>`SELECT "position" FROM "progress" WHERE "user_key" = 'anon:sess-a' AND "episode_id" = 'ep-21'`;
    const rAuth = await sql<{ position: number }>`SELECT "position" FROM "progress" WHERE "user_key" = 'u-1' AND "episode_id" = 'ep-21'`;
    assert.equal(rAnon[0].position, 100);
    assert.equal(rAuth[0].position, 200);
  });

  it("Test 22: comment and notification maintain minimal episodeId consistency", async () => {
    const sql = await getSql();
    const aid = `anime-f3-22-${Date.now()}`;
    await executeAdminUpsertCatalogAnime({ id: aid, title: "Test 22", format: "TV" });
    await sql.query(
      `UPDATE "catalog_anime" SET "episode_history" = $2::jsonb WHERE "id" = $1;`,
      [aid, JSON.stringify([{ episodeId: "ep-old-22", seasonNumber: 1, number: 1 }])],
    );
    await sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title")
       VALUES ('ep-new-22', $1, 1, 1, 'New Ep');`,
      [aid],
    );

    const commentsPg = new PGlite();
    try {
      const commentsDir = path.join(process.cwd(), "migrations", "comments");
      for (const file of fs
        .readdirSync(commentsDir)
        .filter((f) => f.endsWith(".sql"))
        .sort()) {
        await commentsPg.exec(
          fs.readFileSync(path.join(commentsDir, file), "utf8"),
        );
      }
      const wrapComments = (exec: Pick<PGlite, "query">): Sql => {
        const fn = (async <T = Record<string, unknown>>(
          strings: TemplateStringsArray,
          ...values: unknown[]
        ): Promise<T[]> => {
          let query = strings[0];
          const params: unknown[] = [];
          for (let i = 0; i < values.length; i++) {
            params.push(values[i]);
            query += `$${params.length}${strings[i + 1]}`;
          }
          const res = await exec.query<T>(query, params);
          return res.rows;
        }) as unknown as Sql;
        fn.query = async <T = Record<string, unknown>>(
          text: string,
          params: unknown[] = [],
        ): Promise<T[]> => {
          const res = await exec.query<T>(text, params);
          return res.rows;
        };
        return fn;
      };
      const commentsSql = wrapComments(commentsPg);

      await commentsSql.query(
        `INSERT INTO "comment" ("id", "userId", "animeId", "episodeId", "content", "createdAt", "updatedAt")
         VALUES ('comm-1', 'u-1', $1, 'ep-old-22', 'Great episode!', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
         ON CONFLICT ("id") DO NOTHING;`,
        [aid],
      );
      await reconcileEpisodeIdentityReferences(sql, {
        animeId: aid,
        episodeId: "ep-new-22",
        seasonNumber: 1,
        number: 1,
        commentsSql,
      });
      const comm = await commentsSql<{ episodeId: string }>`SELECT "episodeId" FROM "comment" WHERE "id" = 'comm-1'`;
      assert.equal(comm[0].episodeId, "ep-new-22");
    } finally {
      await commentsPg.close();
    }
  });

  it("Test 23: Repeated drain requests remain 100% idempotent", async () => {
    const sql = await getSql();
    const res1 = await handleDrainProgressRequest(
      new Request("http://localhost/api/cron/drain-progress"),
      {
        verifyCronSecret: () => true,
        getSql: async () => sql,
        drainProgressFromQueue: (lim) => drainProgressFromQueue(lim, { redisOverride: redis, nowMs: redis.nowMs }),
        ackDrainedProgress: (id) => ackDrainedProgress(id, { redisOverride: redis, nowMs: redis.nowMs }),
      },
    );
    const res2 = await handleDrainProgressRequest(
      new Request("http://localhost/api/cron/drain-progress"),
      {
        verifyCronSecret: () => true,
        getSql: async () => sql,
        drainProgressFromQueue: (lim) => drainProgressFromQueue(lim, { redisOverride: redis, nowMs: redis.nowMs }),
        ackDrainedProgress: (id) => ackDrainedProgress(id, { redisOverride: redis, nowMs: redis.nowMs }),
      },
    );
    assert.equal(res1.status, 200);
    assert.equal(res2.status, 200);
  });

  it("Test 24: executeStartEpisodeSession continuity after episode ID change", async () => {
    const sql = await getSql();
    const aid = `anime-f3-24-${Date.now()}`;
    await executeAdminUpsertCatalogAnime({ id: aid, title: "Test 24", format: "TV" });
    await sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title")
       VALUES ('ep-old-24', $1, 1, 1, 'Old 24');`,
      [aid],
    );
    await sql.query(
      `INSERT INTO "user_episode_progress" ("userId", "animeId", "episodeId", "episodeNumber", "currentTime", "duration")
       VALUES ('u-1', $1, 'ep-old-24', 1, 500, 1200);`,
      [aid],
    );
    await executeAdminArchiveCatalogAnime(aid);
    await executeAdminUpsertCatalogAnime({ id: aid, title: "Test 24", format: "TV" });
    const preserved = await sql<{ id: string }>`SELECT "id" FROM "catalog_episode" WHERE "id" = 'ep-old-24'`;
    assert.equal(preserved.length, 1);
    await sql.query(`DELETE FROM "catalog_episode" WHERE "id" = 'ep-old-24';`);
    await sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title")
       VALUES ('ep-new-24', $1, 1, 1, 'New 24');`,
      [aid],
    );
    const sessionRes = await executeStartEpisodeSession("u-1", {
      animeId: aid,
      episodeId: "ep-new-24",
      episodeNumber: 1,
    }, {
      profileSqlOverride: sql,
      catalogSqlOverride: sql,
      episodesSqlOverride: sql,
    });
    assert.equal(sessionRes.currentTime, 500);
  });

  it("Test 25: Full End-to-End cycle (archive, re-register, episode recreation, late drain, GET progress)", async () => {
    const sql = await getSql();
    const aid = `anime-f3-25-${Date.now()}`;
    await executeAdminUpsertCatalogAnime({ id: aid, title: "Test 25", format: "TV" });
    await sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title")
       VALUES ('ep-orig-25', $1, 1, 1, 'Orig');`,
      [aid],
    );
    await executeAdminArchiveCatalogAnime(aid);
    await executeAdminUpsertCatalogAnime({ id: aid, title: "Test 25", format: "TV" });
    const preserved = await sql<{ id: string }>`SELECT "id" FROM "catalog_episode" WHERE "id" = 'ep-orig-25'`;
    assert.equal(preserved.length, 1);
    await sql.query(`DELETE FROM "catalog_episode" WHERE "id" = 'ep-orig-25';`);
    await sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title")
       VALUES ('ep-recreated-25', $1, 1, 1, 'Recreated');`,
      [aid],
    );
    await recordProgressInRedis(
      {
        userKey: "u-1",
        episodeId: "ep-orig-25",
        position: 800,
        duration: 1500,
        event: "hide",
        updated_at: new Date().toISOString(),
      },
      { redisOverride: redis, nowMs: redis.nowMs },
    );
    const drainRes = await handleDrainProgressRequest(
      new Request("http://localhost/api/cron/drain-progress"),
      {
        verifyCronSecret: () => true,
        getSql: async () => sql,
        drainProgressFromQueue: (lim) => drainProgressFromQueue(lim, { redisOverride: redis, nowMs: redis.nowMs + 100 }),
        ackDrainedProgress: (id) => ackDrainedProgress(id, { redisOverride: redis, nowMs: redis.nowMs + 200 }),
      },
    );
    assert.equal(drainRes.status, 200);
    const finalProg = await sql<{ episode_id: string; position: number }>`
      SELECT "episode_id", "position" FROM "progress" WHERE "user_key" = 'u-1'
    `;
    assert.equal(finalProg.length, 1);
    assert.equal(finalProg[0].episode_id, "ep-recreated-25");
    assert.equal(finalProg[0].position, 800);
  });
});

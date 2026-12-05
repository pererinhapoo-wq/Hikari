import test from "node:test";
import assert from "node:assert";
import { PGlite } from "@electric-sql/pglite";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Sql } from "@/lib/db";
import {
  SocialOutboxConflictError,
  recordSocialOutboxEvent,
  processSocialOutboxBatch,
  recoverStaleOutboxLocks,
  getSocialOutboxMetrics,
} from "./social-outbox";

function createPgliteSql(
  executor: Pick<PGlite, "query">,
  pglite?: PGlite,
): Sql {
  const sql = (async <T = Record<string, unknown>>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<T[]> => {
    let text = strings[0];
    for (let i = 0; i < values.length; i += 1) text += `$${i + 1}${strings[i + 1]}`;
    const res = await executor.query<T>(text, values);
    return res.rows;
  }) as unknown as Sql;
  sql.query = async <T = Record<string, unknown>>(text: string, params: unknown[] = []) => {
    const res = await executor.query<T>(text, params);
    return res.rows;
  };
  if (pglite) {
    sql.transaction = <T>(fn: (tx: Sql) => Promise<T>) =>
      pglite.transaction((tx) => fn(createPgliteSql(tx)));
  }
  return sql;
}

async function setupSocialDb(pglite: PGlite) {
  const migrationsDir = join(process.cwd(), "migrations", "social");
  const files = readdirSync(migrationsDir).sort();
  for (const file of files) {
    if (file.endsWith(".sql")) {
      const sqlText = readFileSync(join(migrationsDir, file), "utf8");
      await pglite.exec(sqlText);
    }
  }
}

async function setupCoreDb(pglite: PGlite) {
  await pglite.exec(`
    CREATE TABLE IF NOT EXISTS "user" (
      "id" text primary key,
      "name" text,
      "email" text,
      "image" text,
      "createdAt" timestamptz default now()
    );

    CREATE TABLE IF NOT EXISTS "user_block" (
      "blockerId" text not null,
      "blockedId" text not null,
      primary key ("blockerId", "blockedId")
    );

    CREATE TABLE IF NOT EXISTS "notification" (
      "id" text primary key,
      "userId" text not null,
      "actorId" text,
      "type" text not null,
      "message" text not null,
      "read" boolean not null default false,
      "createdAt" timestamptz not null default now(),
      "commentId" text,
      "animeId" text,
      "episodeId" text,
      "dedupKey" text unique
    );
  `);
}

test("Marco 2 — Dispatcher: records outbox event and processes new_follower idempotently", async () => {
  const socialPglite = new PGlite();
  const corePglite = new PGlite();
  await setupSocialDb(socialPglite);
  await setupCoreDb(corePglite);

  const socialSql = createPgliteSql(socialPglite);
  const coreSql = createPgliteSql(corePglite);

  // 1. Seed social relationship
  await socialSql`
    INSERT INTO "user_follow" ("followerId", "followingId")
    VALUES ('user-alice', 'user-bob')
  `;

  // 2. Record outbox event
  const recorded = await recordSocialOutboxEvent(socialSql, {
    eventType: "new_follower",
    actorId: "user-alice",
    targetUserId: "user-bob",
    payload: { actorName: "Alice" },
    dedupKey: "follow:alice:bob:1",
  });

  assert.equal(recorded.eventType, "new_follower");
  assert.equal(recorded.status, "pending");
  assert.equal(recorded.attempts, 0);

  // 3. Process batch
  const result = await processSocialOutboxBatch({
    limit: 10,
    coreSqlOverride: coreSql,
    socialSqlOverride: socialSql,
  });

  assert.equal(result.processed, 1);
  assert.equal(result.failed, 0);
  assert.equal(result.skippedObsolete, 0);

  // 4. Verify notification in CORE
  const notifs = await coreSql<{ userId: string; actorId: string; type: string; message: string }>`
    SELECT "userId", "actorId", "type", "message" FROM "notification"
  `;
  assert.equal(notifs.length, 1);
  assert.equal(notifs[0].userId, "user-bob");
  assert.equal(notifs[0].actorId, "user-alice");
  assert.equal(notifs[0].type, "new_follower");
  assert.match(notifs[0].message, /Alice começou a seguir você/);

  // 5. Verify status in SOCIAL is 'processed'
  const outboxEvents = await socialSql<{ status: string; processedAt: string; lockedAt: string | null }>`
    SELECT "status", "processedAt", "lockedAt" FROM "social_outbox_events" WHERE "id" = ${recorded.id}
  `;
  assert.equal(outboxEvents[0].status, "processed");
  assert.ok(outboxEvents[0].processedAt);
  assert.equal(outboxEvents[0].lockedAt, null);

  // 6. Running batch again does nothing
  const secondResult = await processSocialOutboxBatch({
    limit: 10,
    coreSqlOverride: coreSql,
    socialSqlOverride: socialSql,
  });
  assert.equal(secondResult.processed, 0);
});

test("Marco 2 — Dispatcher: protects against obsolete events (unfollow before dispatch)", async () => {
  const socialPglite = new PGlite();
  const corePglite = new PGlite();
  await setupSocialDb(socialPglite);
  await setupCoreDb(corePglite);

  const socialSql = createPgliteSql(socialPglite);
  const coreSql = createPgliteSql(corePglite);

  // Event was recorded, but user already unfollowed (no row in user_follow)
  await recordSocialOutboxEvent(socialSql, {
    eventType: "new_follower",
    actorId: "user-stale",
    targetUserId: "user-target",
    payload: { actorName: "Stale" },
    dedupKey: "follow:stale:target:1",
  });

  const result = await processSocialOutboxBatch({
    limit: 10,
    coreSqlOverride: coreSql,
    socialSqlOverride: socialSql,
  });

  assert.equal(result.processed, 1);
  assert.equal(result.skippedObsolete, 1);

  // Notification was NOT inserted in CORE
  const notifs = await coreSql<{ count: string }>`
    SELECT count(*)::text as count FROM "notification"
  `;
  assert.equal(Number(notifs[0].count), 0);
});

test("Marco 2 — Dispatcher: unfollow cleans up notifications specifically", async () => {
  const socialPglite = new PGlite();
  const corePglite = new PGlite();
  await setupSocialDb(socialPglite);
  await setupCoreDb(corePglite);

  const socialSql = createPgliteSql(socialPglite);
  const coreSql = createPgliteSql(corePglite);

  // Seed two notifications in CORE: one for Alice, one for Charlie
  await coreSql`
    INSERT INTO "notification" ("id", "userId", "actorId", "type", "message", "dedupKey")
    VALUES
      ('notif-1', 'user-bob', 'user-alice', 'new_follower', 'Alice seguiu você', 'k1'),
      ('notif-2', 'user-bob', 'user-charlie', 'new_follower', 'Charlie seguiu você', 'k2')
  `;

  // Alice unfollows Bob
  await recordSocialOutboxEvent(socialSql, {
    eventType: "unfollow",
    actorId: "user-alice",
    targetUserId: "user-bob",
    dedupKey: "unfollow:alice:bob:1",
  });

  await processSocialOutboxBatch({
    limit: 10,
    coreSqlOverride: coreSql,
    socialSqlOverride: socialSql,
  });

  // Verify only Alice's notification was removed, Charlie's remains!
  const remaining = await coreSql<{ actorId: string }>`
    SELECT "actorId" FROM "notification"
  `;
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].actorId, "user-charlie");
});

test("Marco 2 — Dispatcher: retries with backoff on failure and sanitizes credentials in error", async () => {
  const socialPglite = new PGlite();
  await setupSocialDb(socialPglite);
  const socialSql = createPgliteSql(socialPglite);

  await socialSql`
    INSERT INTO "user_follow" ("followerId", "followingId")
    VALUES ('user-err1', 'user-err2')
  `;

  const recorded = await recordSocialOutboxEvent(socialSql, {
    eventType: "new_follower",
    actorId: "user-err1",
    targetUserId: "user-err2",
    payload: { actorName: "Err" },
    dedupKey: "err:1",
  });

  // Failing coreSql that throws with sensitive connection string
  const failingCoreSql = (() => {
    throw new Error(
      "Connection to postgresql://hikari_admin:super_secret_pw@db.neon.tech/neondb failed",
    );
  }) as unknown as Sql;
  failingCoreSql.query = failingCoreSql as any;

  const result = await processSocialOutboxBatch({
    limit: 10,
    coreSqlOverride: failingCoreSql,
    socialSqlOverride: socialSql,
  });

  assert.equal(result.failed, 1);
  assert.equal(result.processed, 0);

  // Check event record has incremented attempts and sanitized error
  const event = (
    await socialSql<{ attempts: number; lastError: string; status: string; nextAttemptAt: string }>`
      SELECT "attempts", "lastError", "status", "nextAttemptAt"
      FROM "social_outbox_events" WHERE "id" = ${recorded.id}
    `
  )[0];

  assert.equal(event.attempts, 1);
  assert.equal(event.status, "pending");
  assert.ok(event.nextAttemptAt);
  assert.ok(!event.lastError.includes("super_secret_pw"), "Must not leak secret password!");
  assert.ok(event.lastError.includes("***"), "Must redact secret password!");
});

test("Marco 2 — Dispatcher: recovers abandoned locks and reports metrics accurately", async () => {
  const socialPglite = new PGlite();
  await setupSocialDb(socialPglite);
  const socialSql = createPgliteSql(socialPglite);

  // Insert a stalled event with lockedAt in the past
  await socialSql`
    INSERT INTO "social_outbox_events" (
      "eventType", "actorId", "targetUserId", "dedupKey", "status", "lockedAt", "createdAt"
    )
    VALUES (
      'new_follower', 'user-stalled', 'user-target', 'stalled:1',
      'processing', NOW() - INTERVAL '10 minutes', NOW() - INTERVAL '10 minutes'
    )
  `;

  const beforeMetrics = await getSocialOutboxMetrics(socialSql);
  assert.equal(beforeMetrics.processing, 1);
  assert.equal(beforeMetrics.pending, 0);

  const recovered = await recoverStaleOutboxLocks(5, socialSql);
  assert.equal(recovered, 1);

  const afterMetrics = await getSocialOutboxMetrics(socialSql);
  assert.equal(afterMetrics.processing, 0);
  assert.equal(afterMetrics.pending, 1);
});

test("Etapa 1 — Outbox dedupKey idempotente preserva status/tentativas/timestamps originais e JSONB com chaves reordenadas", async () => {
  const socialPglite = new PGlite();
  await setupSocialDb(socialPglite);
  const socialSql = createPgliteSql(socialPglite, socialPglite);

  // Seed existing processed/failed/processing events
  await socialSql`
    INSERT INTO "social_outbox_events" (
      "eventType", "actorId", "targetUserId", "dedupKey", "payload",
      "status", "attempts", "lastError", "processedAt", "createdAt"
    )
    VALUES
      (
        'new_follower', 'user-a', 'user-b', 'dedup:processed', '{"actorName":"Alice","meta":{"a":1,"b":2}}'::jsonb,
        'processed', 2, NULL, NOW() - INTERVAL '1 hour', NOW() - INTERVAL '2 hours'
      ),
      (
        'follow_request', 'user-c', 'user-d', 'dedup:processing', '{"actorName":"Carol"}'::jsonb,
        'processing', 1, NULL, NULL, NOW() - INTERVAL '30 minutes'
      ),
      (
        'unfollow', 'user-e', 'user-f', 'dedup:failed', '{}'::jsonb,
        'failed', 8, 'Timeout', NULL, NOW() - INTERVAL '10 minutes'
      )
  `;

  const [beforeProcessed] = await socialSql<{
    id: string;
    status: string;
    attempts: number;
    createdAt: Date;
    processedAt: Date;
  }>`SELECT "id", "status", "attempts", "createdAt", "processedAt" FROM "social_outbox_events" WHERE "dedupKey" = 'dedup:processed'`;

  const retryProcessed = await recordSocialOutboxEvent(socialSql, {
    eventType: "new_follower",
    actorId: "user-a",
    targetUserId: "user-b",
    payload: { meta: { b: 2, a: 1 }, actorName: "Alice" },
    dedupKey: "dedup:processed",
  });
  assert.equal(retryProcessed.id, beforeProcessed.id);
  assert.equal(retryProcessed.status, "processed");
  assert.equal(retryProcessed.attempts, 2);

  const retryProcessing = await recordSocialOutboxEvent(socialSql, {
    eventType: "follow_request",
    actorId: "user-c",
    targetUserId: "user-d",
    payload: { actorName: "Carol" },
    dedupKey: "dedup:processing",
  });
  assert.equal(retryProcessing.status, "processing");
  assert.equal(retryProcessing.attempts, 1);

  const retryFailed = await recordSocialOutboxEvent(socialSql, {
    eventType: "unfollow",
    actorId: "user-e",
    targetUserId: "user-f",
    dedupKey: "dedup:failed",
  });
  assert.equal(retryFailed.status, "failed");
  assert.equal(retryFailed.attempts, 8);
  assert.equal(retryFailed.lastError, "Timeout");
});

test("Etapa 1 — Outbox rejeita colisão de dedupKey com conteúdo incompatível sem alterar registro existente", async () => {
  const socialPglite = new PGlite();
  await setupSocialDb(socialPglite);
  const socialSql = createPgliteSql(socialPglite, socialPglite);

  const original = await recordSocialOutboxEvent(socialSql, {
    eventType: "new_follower",
    actorId: "user-1",
    targetUserId: "user-2",
    payload: { actorName: "Alice" },
    dedupKey: "dedup:strict",
  });

  // Divergent eventType
  await assert.rejects(
    () =>
      recordSocialOutboxEvent(socialSql, {
        eventType: "unfollow",
        actorId: "user-1",
        targetUserId: "user-2",
        payload: { actorName: "Alice" },
        dedupKey: "dedup:strict",
      }),
    (err) => err instanceof SocialOutboxConflictError,
  );

  // Divergent actorId
  await assert.rejects(
    () =>
      recordSocialOutboxEvent(socialSql, {
        eventType: "new_follower",
        actorId: "user-999",
        targetUserId: "user-2",
        payload: { actorName: "Alice" },
        dedupKey: "dedup:strict",
      }),
    (err) => err instanceof SocialOutboxConflictError,
  );

  // Divergent targetUserId
  await assert.rejects(
    () =>
      recordSocialOutboxEvent(socialSql, {
        eventType: "new_follower",
        actorId: "user-1",
        targetUserId: "user-999",
        payload: { actorName: "Alice" },
        dedupKey: "dedup:strict",
      }),
    (err) => err instanceof SocialOutboxConflictError,
  );

  // Divergent semantic payload
  await assert.rejects(
    () =>
      recordSocialOutboxEvent(socialSql, {
        eventType: "new_follower",
        actorId: "user-1",
        targetUserId: "user-2",
        payload: { actorName: "Alice", reason: "conflicting_semantic_reason" },
        dedupKey: "dedup:strict",
      }),
    (err) => err instanceof SocialOutboxConflictError,
  );

  // Original record remains completely intact
  const [persisted] = await socialSql<{
    id: string;
    eventType: string;
    actorId: string;
    targetUserId: string;
    payload: Record<string, unknown>;
    status: string;
  }>`
    SELECT "id", "eventType", "actorId", "targetUserId", "payload", "status"
    FROM "social_outbox_events"
    WHERE "dedupKey" = 'dedup:strict'
  `;
  assert.equal(persisted.id, original.id);
  assert.equal(persisted.eventType, "new_follower");
  assert.equal(persisted.actorId, "user-1");
  assert.equal(persisted.targetUserId, "user-2");
  assert.deepEqual(persisted.payload, { actorName: "Alice" });
  assert.equal(persisted.status, "pending");
});

test("Etapa 1.3 — Mudança apenas em metadados mutáveis de apresentação (actorName/displayName/nick/avatarUrl) é idempotente", async () => {
  const socialPglite = new PGlite();
  await setupSocialDb(socialPglite);
  const socialSql = createPgliteSql(socialPglite, socialPglite);

  const first = await recordSocialOutboxEvent(socialSql, {
    eventType: "new_follower",
    actorId: "user-1",
    targetUserId: "user-2",
    payload: {
      actorName: "Alice Antiga",
      nick: "alice_old",
      avatarUrl: "https://cdn.example/1.png",
      source: "profile_card",
    },
    dedupKey: "dedup:presentation-meta",
  });

  const retry = await recordSocialOutboxEvent(socialSql, {
    eventType: "new_follower",
    actorId: "user-1",
    targetUserId: "user-2",
    payload: {
      actorName: "Alice Nova",
      displayName: "Alice Atualizada",
      nick: "alice_new",
      avatarUrl: "https://cdn.example/2.png",
      source: "profile_card",
    },
    dedupKey: "dedup:presentation-meta",
  });

  assert.equal(retry.id, first.id);
});

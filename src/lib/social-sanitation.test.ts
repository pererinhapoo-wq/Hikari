import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import type { Sql } from "@/lib/db";
import { withSocialTransaction } from "@/lib/social-db";
import {
  SocialOutboxConflictError,
  processSocialOutboxBatch,
  recordSocialOutboxEvent,
} from "@/lib/social-outbox";
import {
  buildSocialOperationDedupKey,
  capturePreBlockFollowWatermark,
  socialFollowUser,
  socialUnfollowUser,
  socialCancelFollowRequest,
  socialAcceptFollowRequest,
  socialRejectFollowRequest,
  socialRemoveFollower,
  socialClearFollowRequestsOnBlock,
  SocialMutationError,
} from "@/lib/social-mutations";
import { handleSocialOutboxCron } from "@/routes/api/cron.social-outbox";
import {
  executeAcceptFollowRequest,
  executeBlockUser,
  executeCancelFollowRequest,
  executeFollowUser,
  executeRejectFollowRequest,
  executeRemoveFollower,
  executeUnblockUser,
  executeUnfollowUser,
  blockTargetSchema,
  followRequestActionSchema,
  followTargetSchema,
  removeFollowerSchema,
} from "@/lib/profile.functions";
import { executeProfileFollowHttpRequest } from "@/lib/profile-follow-http.server";
import {
  createSocialOperationId,
  SocialOperationIdValidationError,
  validateSocialOperationId,
} from "@/lib/social-operation-id";
import {
  deriveScopedLedgerOperationId,
  verifyAggregateLedgerChain,
  verifyGlobalLedgerIntegrity,
} from "@/lib/social-ledger";
import {
  CORE_BLOCK_OP_DOMAIN,
  CoreBlockOutboxLeaseLostError,
  deriveCoreBlockOperationId,
  dispatchCoreBlockOutboxEventById,
  processCoreBlockOutboxBatch,
  reconcileCoreBlockOutbox,
  reconstructMissingCoreBlockOutboxInCoreTx,
  recordCoreBlockWithOutboxInCoreTx,
  recordCoreUnblockInCoreTx,
  recoverStaleCoreBlockOutboxLocks,
} from "@/lib/core-block-outbox";

function createRunner(executor: Pick<PGlite, "query">) {
  return async <T = Record<string, unknown>>(
    text: string,
    params: unknown[] = [],
  ): Promise<T[]> => {
    const res = await executor.query<T>(text, params);
    return res.rows;
  };
}

function wrapPGlite(
  executor: Pick<PGlite, "query">,
  pg?: PGlite,
  options: { omitTransaction?: boolean } = {},
): Sql {
  const run = createRunner(executor);
  const sqlFn = (async <T = Record<string, unknown>>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<T[]> => {
    let query = strings[0];
    const params: unknown[] = [];
    for (let i = 0; i < values.length; i += 1) {
      params.push(values[i]);
      query += `$${params.length}${strings[i + 1]}`;
    }
    return run<T>(query, params);
  }) as unknown as Sql;

  sqlFn.query = run;

  if (pg && !options.omitTransaction) {
    sqlFn.transaction = <T>(fn: (tx: Sql) => Promise<T>) =>
      pg.transaction((tx) => fn(wrapPGlite(tx)));
  }

  return sqlFn;
}

async function setupDatabases() {
  const corePg = new PGlite();
  const socialPg = new PGlite();
  const profilePg = new PGlite();

  const profileMigration = fs.readFileSync(
    path.join(process.cwd(), "migrations/profile/0001_profile_base.sql"),
    "utf8",
  );
  await profilePg.exec(profileMigration);
  await profilePg.exec(`
    INSERT INTO "profile" ("userId", "nick", "displayName", "accountType", "allowFollowers") VALUES
      ('user_alice', 'alice', 'Alice', 'public', true),
      ('user_bob', 'bob', 'Bob', 'public', true),
      ('user_private', 'priv', 'Private Owner', 'private', true);
  `);

  await corePg.exec(`
    CREATE TABLE "user" (
      "id" text PRIMARY KEY,
      "name" text,
      "email" text,
      "emailVerified" boolean DEFAULT false,
      "image" text,
      "createdAt" timestamptz DEFAULT now(),
      "updatedAt" timestamptz DEFAULT now()
    );

    CREATE TABLE "profile" (
      "id" text PRIMARY KEY,
      "userId" text UNIQUE REFERENCES "user"("id") ON DELETE CASCADE,
      "nick" text UNIQUE,
      "displayName" text,
      "avatarUrl" text,
      "accountType" text DEFAULT 'public',
      "allowFollowers" boolean DEFAULT true,
      "createdAt" timestamptz DEFAULT now(),
      "updatedAt" timestamptz DEFAULT now()
    );

    CREATE TABLE "user_block" (
      "blockerId" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
      "blockedId" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
      "createdAt" timestamptz DEFAULT now(),
      PRIMARY KEY ("blockerId", "blockedId")
    );

    CREATE TABLE "notification" (
      "id" text PRIMARY KEY,
      "userId" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
      "actorId" text REFERENCES "user"("id") ON DELETE SET NULL,
      "type" text NOT NULL,
      "message" text NOT NULL,
      "commentId" text,
      "animeId" text,
      "episodeId" text,
      "dedupKey" text UNIQUE,
      "read" boolean DEFAULT false,
      "createdAt" timestamptz DEFAULT now()
    );
  `);

  const coreBlockOutboxMigration = fs.readFileSync(
    path.join(process.cwd(), "migrations/0055_core_block_outbox.sql"),
    "utf8",
  );
  await corePg.exec(coreBlockOutboxMigration);

  await corePg.exec(`
    INSERT INTO "user" ("id", "name") VALUES
      ('user_alice', 'Alice'),
      ('user_bob', 'Bob'),
      ('user_private', 'PrivateOwner');

    INSERT INTO "profile" ("id", "userId", "nick", "displayName", "accountType", "allowFollowers") VALUES
      ('p_alice', 'user_alice', 'alice', 'Alice', 'public', true),
      ('p_bob', 'user_bob', 'bob', 'Bob', 'public', true),
      ('p_private', 'user_private', 'priv', 'Private Owner', 'private', true);
  `);

  const migration1 = fs.readFileSync(
    path.join(process.cwd(), "migrations/social/0001_social_follow.sql"),
    "utf8",
  );
  const migration2 = fs.readFileSync(
    path.join(process.cwd(), "migrations/social/0002_social_outbox.sql"),
    "utf8",
  );
  const migration3 = fs.readFileSync(
    path.join(process.cwd(), "migrations/social/0003_social_ledger.sql"),
    "utf8",
  );
  await socialPg.exec(migration1);
  await socialPg.exec(migration2);
  await socialPg.exec(migration3);

  await socialPg.exec(`
    CREATE OR REPLACE FUNCTION fail_outbox_insert_trigger()
    RETURNS trigger AS $$
    BEGIN
      RAISE EXCEPTION 'simulated_outbox_failure';
    END;
    $$ LANGUAGE plpgsql;
  `);

  return {
    corePg,
    socialPg,
    profilePg,
    coreSql: wrapPGlite(corePg, corePg),
    socialSql: wrapPGlite(socialPg, socialPg),
    profileSql: wrapPGlite(profilePg, profilePg),
    nonTxSocialSql: wrapPGlite(socialPg, socialPg, { omitTransaction: true }),
  };
}

async function enableOutboxFailure(socialPg: PGlite) {
  await socialPg.exec(`
    DROP TRIGGER IF EXISTS trg_fail_outbox_insert ON "social_outbox_events";
    CREATE TRIGGER trg_fail_outbox_insert
    BEFORE INSERT ON "social_outbox_events"
    FOR EACH ROW EXECUTE FUNCTION fail_outbox_insert_trigger();
  `);
}

async function disableOutboxFailure(socialPg: PGlite) {
  await socialPg.exec(`
    DROP TRIGGER IF EXISTS trg_fail_outbox_insert ON "social_outbox_events";
  `);
}

test("Etapa 1 — Atomicidade: falha na outbox reverte todas as 6 mutações sociais via ROLLBACK", async (t) => {
  await t.test("1. socialFollowUser (público) reverte user_follow se outbox falhar", async () => {
    const { socialPg, coreSql, socialSql, profileSql } = await setupDatabases();
    await enableOutboxFailure(socialPg);

    await assert.rejects(
      () =>
        socialFollowUser({
          viewerId: "user_alice",
          targetUserId: "user_bob",
          coreSqlOverride: coreSql,
          socialSqlOverride: socialSql,
          profileSqlOverride: profileSql,
        }),
      /simulated_outbox_failure/,
    );

    await disableOutboxFailure(socialPg);
    const follows = await socialSql`SELECT * FROM "user_follow"`;
    const outbox = await socialSql`SELECT * FROM "social_outbox_events"`;
    assert.equal(follows.length, 0);
    assert.equal(outbox.length, 0);
  });

  await t.test("2. socialFollowUser (privado) reverte user_follow_request se outbox falhar", async () => {
    const { socialPg, coreSql, socialSql, profileSql } = await setupDatabases();
    await enableOutboxFailure(socialPg);

    await assert.rejects(
      () =>
        socialFollowUser({
          viewerId: "user_alice",
          targetUserId: "user_private",
          coreSqlOverride: coreSql,
          socialSqlOverride: socialSql,
          profileSqlOverride: profileSql,
        }),
      /simulated_outbox_failure/,
    );

    await disableOutboxFailure(socialPg);
    const requests = await socialSql`SELECT * FROM "user_follow_request"`;
    const outbox = await socialSql`SELECT * FROM "social_outbox_events"`;
    assert.equal(requests.length, 0);
    assert.equal(outbox.length, 0);
  });

  await t.test("3. socialUnfollowUser reverte DELETE em user_follow se outbox falhar", async () => {
    const { socialPg, coreSql, socialSql, profileSql } = await setupDatabases();
    await socialSql`
      INSERT INTO "user_follow" ("followerId", "followingId")
      VALUES ('user_alice', 'user_bob')
    `;
    await enableOutboxFailure(socialPg);

    await assert.rejects(
      () =>
        socialUnfollowUser({
          viewerId: "user_alice",
          targetUserId: "user_bob",
          coreSqlOverride: coreSql,
          socialSqlOverride: socialSql,
        }),
      /simulated_outbox_failure/,
    );

    await disableOutboxFailure(socialPg);
    const follows = await socialSql`SELECT * FROM "user_follow"`;
    const outbox = await socialSql`SELECT * FROM "social_outbox_events"`;
    assert.equal(follows.length, 1);
    assert.equal(outbox.length, 0);
  });

  await t.test("4. socialCancelFollowRequest reverte DELETE em user_follow_request se outbox falhar", async () => {
    const { socialPg, coreSql, socialSql, profileSql } = await setupDatabases();
    await socialSql`
      INSERT INTO "user_follow_request" ("requesterId", "targetId", "status")
      VALUES ('user_alice', 'user_private', 'pending')
    `;
    await enableOutboxFailure(socialPg);

    await assert.rejects(
      () =>
        socialCancelFollowRequest({
          viewerId: "user_alice",
          targetUserId: "user_private",
          coreSqlOverride: coreSql,
          socialSqlOverride: socialSql,
        }),
      /simulated_outbox_failure/,
    );

    await disableOutboxFailure(socialPg);
    const requests = await socialSql`SELECT * FROM "user_follow_request"`;
    const outbox = await socialSql`SELECT * FROM "social_outbox_events"`;
    assert.equal(requests.length, 1);
    assert.equal(outbox.length, 0);
  });

  await t.test("5. socialAcceptFollowRequest reverte DELETE de request e INSERT de follow se outbox falhar", async () => {
    const { socialPg, coreSql, socialSql, profileSql } = await setupDatabases();
    await socialSql`
      INSERT INTO "user_follow_request" ("requesterId", "targetId", "status")
      VALUES ('user_alice', 'user_private', 'pending')
    `;
    await enableOutboxFailure(socialPg);

    await assert.rejects(
      () =>
        socialAcceptFollowRequest({
          ownerId: "user_private",
          requesterId: "user_alice",
          coreSqlOverride: coreSql,
          socialSqlOverride: socialSql,
          profileSqlOverride: profileSql,
        }),
      /simulated_outbox_failure/,
    );

    await disableOutboxFailure(socialPg);
    const requests = await socialSql`SELECT * FROM "user_follow_request"`;
    const follows = await socialSql`SELECT * FROM "user_follow"`;
    const outbox = await socialSql`SELECT * FROM "social_outbox_events"`;
    assert.equal(requests.length, 1);
    assert.equal(follows.length, 0);
    assert.equal(outbox.length, 0);
  });

  await t.test("6. socialRejectFollowRequest reverte DELETE em user_follow_request se outbox falhar", async () => {
    const { socialPg, coreSql, socialSql, profileSql } = await setupDatabases();
    await socialSql`
      INSERT INTO "user_follow_request" ("requesterId", "targetId", "status")
      VALUES ('user_alice', 'user_private', 'pending')
    `;
    await enableOutboxFailure(socialPg);

    await assert.rejects(
      () =>
        socialRejectFollowRequest({
          ownerId: "user_private",
          requesterId: "user_alice",
          coreSqlOverride: coreSql,
          socialSqlOverride: socialSql,
        }),
      /simulated_outbox_failure/,
    );

    await disableOutboxFailure(socialPg);
    const requests = await socialSql`SELECT * FROM "user_follow_request"`;
    const outbox = await socialSql`SELECT * FROM "social_outbox_events"`;
    assert.equal(requests.length, 1);
    assert.equal(outbox.length, 0);
  });

  await t.test("7. socialRemoveFollower reverte DELETE em user_follow se outbox falhar", async () => {
    const { socialPg, coreSql, socialSql, profileSql } = await setupDatabases();
    await socialSql`
      INSERT INTO "user_follow" ("followerId", "followingId")
      VALUES ('user_alice', 'user_bob')
    `;
    await enableOutboxFailure(socialPg);

    await assert.rejects(
      () =>
        socialRemoveFollower({
          ownerId: "user_bob",
          followerId: "user_alice",
          coreSqlOverride: coreSql,
          socialSqlOverride: socialSql,
        }),
      /simulated_outbox_failure/,
    );

    await disableOutboxFailure(socialPg);
    const follows = await socialSql`SELECT * FROM "user_follow"`;
    const outbox = await socialSql`SELECT * FROM "social_outbox_events"`;
    assert.equal(follows.length, 1);
    assert.equal(outbox.length, 0);
  });

  await t.test("8. Erro no corpo da transação após gravar outbox também faz ROLLBACK completo", async () => {
    const { socialSql } = await setupDatabases();

    await assert.rejects(
      () =>
        withSocialTransaction(async (tx) => {
          await tx`
            INSERT INTO "user_follow" ("followerId", "followingId")
            VALUES ('user_alice', 'user_bob')
          `;
          await recordSocialOutboxEvent(tx, {
            eventType: "new_follower",
            actorId: "user_alice",
            targetUserId: "user_bob",
          });
          throw new Error("simulated_post_outbox_error");
        }, socialSql),
      /simulated_post_outbox_error/,
    );

    const follows = await socialSql`SELECT * FROM "user_follow"`;
    const outbox = await socialSql`SELECT * FROM "social_outbox_events"`;
    assert.equal(follows.length, 0);
    assert.equal(outbox.length, 0);
  });
});

test("Etapa 1 — executeBlockUser: saneamento transacional, outbox bidirecional, preservação de user_follow e propagação de erro", async (t) => {
  await t.test("1. Remove solicitações pendentes nas duas direções e grava eventos exatos na outbox", async () => {
    const { coreSql, socialSql, profileSql } = await setupDatabases();

    await socialSql`
      INSERT INTO "user_follow" ("followerId", "followingId") VALUES
        ('user_alice', 'user_bob'),
        ('user_bob', 'user_alice')
    `;
    await socialSql`
      INSERT INTO "user_follow_request" ("requesterId", "targetId", "status") VALUES
        ('user_alice', 'user_bob', 'pending'),
        ('user_bob', 'user_alice', 'pending')
    `;

    const res = await executeBlockUser(coreSql, "user_alice", "user_bob", socialSql);
    assert.equal(res.success, true);

    const remainingRequests = await socialSql`SELECT * FROM "user_follow_request"`;
    assert.equal(remainingRequests.length, 0);

    // Vínculos em user_follow permanecem preservados
    const follows = await socialSql`SELECT * FROM "user_follow"`;
    assert.equal(follows.length, 2);

    const outbox = await socialSql<{
      eventType: string;
      actorId: string;
      targetUserId: string;
    }>`
      SELECT "eventType", "actorId", "targetUserId"
      FROM "social_outbox_events"
      ORDER BY "eventType" ASC
    `;
    assert.equal(outbox.length, 2);
    assert.deepEqual(outbox[0], {
      eventType: "cancel_request",
      actorId: "user_alice",
      targetUserId: "user_bob",
    });
    assert.deepEqual(outbox[1], {
      eventType: "follow_request_rejected",
      actorId: "user_alice",
      targetUserId: "user_bob",
    });
  });

  await t.test("2. Não grava evento fantasma quando não há solicitação pendente (nem quando há apenas status rejected)", async () => {
    const { coreSql, socialSql, profileSql } = await setupDatabases();

    await socialSql`
      INSERT INTO "user_follow_request" ("requesterId", "targetId", "status")
      VALUES ('user_bob', 'user_alice', 'rejected')
    `;

    const res = await executeBlockUser(coreSql, "user_alice", "user_bob", socialSql);
    assert.equal(res.success, true);

    const outbox = await socialSql`SELECT * FROM "social_outbox_events"`;
    assert.equal(outbox.length, 0);

    const rejectedRows = await socialSql`
      SELECT * FROM "user_follow_request" WHERE "status" = 'rejected'
    `;
    assert.equal(rejectedRows.length, 1);
  });

  await t.test("3. Falha na outbox durante bloqueio reverte remoção de user_follow_request e propaga erro sem catch silencioso", async () => {
    const { socialPg, coreSql, socialSql, profileSql } = await setupDatabases();

    await socialSql`
      INSERT INTO "user_follow_request" ("requesterId", "targetId", "status") VALUES
        ('user_alice', 'user_bob', 'pending'),
        ('user_bob', 'user_alice', 'pending')
    `;
    await enableOutboxFailure(socialPg);

    await assert.rejects(
      () => executeBlockUser(coreSql, "user_alice", "user_bob", socialSql),
      /simulated_outbox_failure/,
    );

    await disableOutboxFailure(socialPg);
    const requests = await socialSql`SELECT * FROM "user_follow_request"`;
    const outbox = await socialSql`SELECT * FROM "social_outbox_events"`;
    assert.equal(requests.length, 2);
    assert.equal(outbox.length, 0);
  });

  await t.test("4. Sem DATABASE_URL_SOCIAL configurada e sem override, executeBlockUser propaga erro explícito", async () => {
    const { coreSql } = await setupDatabases();
    const prev = process.env.DATABASE_URL_SOCIAL;
    delete process.env.DATABASE_URL_SOCIAL;
    try {
      await assert.rejects(
        () => executeBlockUser(coreSql, "user_alice", "user_bob"),
        /DATABASE_URL_SOCIAL/,
      );
    } finally {
      if (prev !== undefined) {
        process.env.DATABASE_URL_SOCIAL = prev;
      }
    }
  });
});

test("Etapa 1 — socialSqlOverride exige .transaction() e impede caminho não transacional", async () => {
  const { coreSql, nonTxSocialSql, socialSql, profileSql } = await setupDatabases();

  await socialSql`
    INSERT INTO "user_follow_request" ("requesterId", "targetId", "status")
    VALUES ('user_alice', 'user_private', 'pending')
  `;

  await assert.rejects(
    () =>
      socialFollowUser({
        viewerId: "user_alice",
        targetUserId: "user_bob",
        coreSqlOverride: coreSql,
        socialSqlOverride: nonTxSocialSql,
        profileSqlOverride: profileSql,
      }),
    /\.transaction\(\)/,
  );

  await assert.rejects(
    () =>
      socialUnfollowUser({
        viewerId: "user_alice",
        targetUserId: "user_bob",
        coreSqlOverride: coreSql,
        socialSqlOverride: nonTxSocialSql,
      }),
    /\.transaction\(\)/,
  );

  await assert.rejects(
    () =>
      socialCancelFollowRequest({
        viewerId: "user_alice",
        targetUserId: "user_private",
        coreSqlOverride: coreSql,
        socialSqlOverride: nonTxSocialSql,
      }),
    /\.transaction\(\)/,
  );

  await assert.rejects(
    () =>
      socialAcceptFollowRequest({
        ownerId: "user_private",
        requesterId: "user_alice",
        coreSqlOverride: coreSql,
        socialSqlOverride: nonTxSocialSql,
        profileSqlOverride: profileSql,
      }),
    /\.transaction\(\)/,
  );

  await assert.rejects(
    () =>
      socialRejectFollowRequest({
        ownerId: "user_private",
        requesterId: "user_alice",
        coreSqlOverride: coreSql,
        socialSqlOverride: nonTxSocialSql,
      }),
    /\.transaction\(\)/,
  );

  await assert.rejects(
    () =>
      socialRemoveFollower({
        ownerId: "user_bob",
        followerId: "user_alice",
        coreSqlOverride: coreSql,
        socialSqlOverride: nonTxSocialSql,
      }),
    /\.transaction\(\)/,
  );

  await assert.rejects(
    () =>
      socialClearFollowRequestsOnBlock({
        blockerId: "user_alice",
        targetUserId: "user_private",
        coreSqlOverride: coreSql,
        socialSqlOverride: nonTxSocialSql,
      }),
    /\.transaction\(\)/,
  );

  await assert.rejects(
    () => executeBlockUser(coreSql, "user_alice", "user_private", nonTxSocialSql),
    /\.transaction\(\)/,
  );

  // Confirm no mutation or outbox event leaked
  const requests = await socialSql`SELECT * FROM "user_follow_request"`;
  const follows = await socialSql`SELECT * FROM "user_follow"`;
  const outbox = await socialSql`SELECT * FROM "social_outbox_events"`;
  assert.equal(requests.length, 1);
  assert.equal(follows.length, 0);
  assert.equal(outbox.length, 0);
});

test("Etapa 1 — Conflito de dedupKey na outbox causa rollback da mutação e socialUnfollowUser evita eventos fantasma", async () => {
  const { coreSql, socialSql, profileSql } = await setupDatabases();

  // Seed conflict key
  await recordSocialOutboxEvent(socialSql, {
    eventType: "new_follower",
    actorId: "user_alice",
    targetUserId: "user_bob",
    payload: { actorName: "Alice" },
    dedupKey: "shared:key",
  });

  // Conflicting payload inside transaction rolls back user_follow insert
  await assert.rejects(
    () =>
      withSocialTransaction(async (tx) => {
        await tx`
          INSERT INTO "user_follow" ("followerId", "followingId")
          VALUES ('user_bob', 'user_alice')
        `;
        await recordSocialOutboxEvent(tx, {
          eventType: "unfollow",
          actorId: "user_bob",
          targetUserId: "user_alice",
          dedupKey: "shared:key",
        });
      }, socialSql),
    (err) => err instanceof SocialOutboxConflictError,
  );

  const followsAfterConflict = await socialSql`SELECT * FROM "user_follow"`;
  assert.equal(followsAfterConflict.length, 0);

  // socialUnfollowUser with no relationship records zero phantom events
  await socialUnfollowUser({
    viewerId: "user_alice",
    targetUserId: "user_bob",
    coreSqlOverride: coreSql,
    socialSqlOverride: socialSql,
  });

  // socialUnfollowUser when pending request exists emits cancel_request
  await socialFollowUser({
    viewerId: "user_alice",
    targetUserId: "user_private",
    coreSqlOverride: coreSql,
    socialSqlOverride: socialSql,
    profileSqlOverride: profileSql,
  });
  await socialUnfollowUser({
    viewerId: "user_alice",
    targetUserId: "user_private",
    coreSqlOverride: coreSql,
    socialSqlOverride: socialSql,
  });

  const events = await socialSql<{ eventType: string; actorId: string; targetUserId: string }>`
    SELECT "eventType", "actorId", "targetUserId"
    FROM "social_outbox_events"
    WHERE "dedupKey" != 'shared:key'
    ORDER BY "createdAt" ASC, "id" ASC
  `;
  assert.deepEqual(events, [
    { eventType: "follow_request", actorId: "user_alice", targetUserId: "user_private" },
    { eventType: "cancel_request", actorId: "user_alice", targetUserId: "user_private" },
  ]);
});

test("Etapa 1.1 — Concorrência em socialFollowUser emite no máximo 1 new_follower e 1 notificação", async (t) => {
  await t.test("1. Barreira determinística força 2 execuções simultâneas após socialIsFollowing = false", async () => {
    const { coreSql, socialSql, profileSql } = await setupDatabases();

    let isFollowingChecks = 0;
    let barrierDone = false;
    let releaseBarrier!: () => void;
    const barrierPromise = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });

    const barrierSocialSql = (async <T = Record<string, unknown>>(
      strings: TemplateStringsArray,
      ...values: unknown[]
    ): Promise<T[]> => {
      const joined = strings.join(" ");
      const rows = await socialSql<T>(strings, ...values);
      if (
        !barrierDone &&
        joined.includes('FROM "user_follow"') &&
        joined.includes('AS "exists"')
      ) {
        isFollowingChecks += 1;
        if (isFollowingChecks === 2) {
          barrierDone = true;
          releaseBarrier();
        } else {
          await barrierPromise;
        }
      }
      return rows;
    }) as unknown as Sql;

    barrierSocialSql.query = socialSql.query.bind(socialSql);
    barrierSocialSql.transaction = socialSql.transaction?.bind(socialSql);

    const [res1, res2] = await Promise.all([
      socialFollowUser({
        viewerId: "user_alice",
        targetUserId: "user_bob",
        coreSqlOverride: coreSql,
        socialSqlOverride: barrierSocialSql,
        profileSqlOverride: profileSql,
      }),
      socialFollowUser({
        viewerId: "user_alice",
        targetUserId: "user_bob",
        coreSqlOverride: coreSql,
        socialSqlOverride: barrierSocialSql,
        profileSqlOverride: profileSql,
      }),
    ]);

    assert.equal(isFollowingChecks, 2);
    assert.equal(res1.status, "following");
    assert.equal(res1.following, true);
    assert.equal(res1.followersCount, 1);
    assert.equal(res2.status, "following");
    assert.equal(res2.following, true);
    assert.equal(res2.followersCount, 1);

    const follows = await socialSql`SELECT * FROM "user_follow"`;
    const outbox = await socialSql<{ eventType: string; actorId: string; targetUserId: string }>`
      SELECT "eventType", "actorId", "targetUserId"
      FROM "social_outbox_events"
    `;
    const notifications = await coreSql<{ type: string }>`
      SELECT "type"
      FROM "notification"
      WHERE "userId" = 'user_bob' AND "actorId" = 'user_alice'
    `;

    assert.equal(follows.length, 1);
    assert.deepEqual(outbox, [
      { eventType: "new_follower", actorId: "user_alice", targetUserId: "user_bob" },
    ]);
    assert.deepEqual(notifications, [{ type: "new_follower" }]);
  });

  await t.test("2. Promise.all direto em socialFollowUser mantém exatamente 1 vínculo e 1 evento", async () => {
    const { coreSql, socialSql, profileSql } = await setupDatabases();

    await Promise.all([
      socialFollowUser({
        viewerId: "user_alice",
        targetUserId: "user_bob",
        coreSqlOverride: coreSql,
        socialSqlOverride: socialSql,
        profileSqlOverride: profileSql,
      }),
      socialFollowUser({
        viewerId: "user_alice",
        targetUserId: "user_bob",
        coreSqlOverride: coreSql,
        socialSqlOverride: socialSql,
        profileSqlOverride: profileSql,
      }),
    ]);

    const follows = await socialSql`SELECT * FROM "user_follow"`;
    const outbox = await socialSql`
      SELECT * FROM "social_outbox_events" WHERE "eventType" = 'new_follower'
    `;
    const notifications = await coreSql`
      SELECT * FROM "notification"
      WHERE "userId" = 'user_bob' AND "actorId" = 'user_alice' AND "type" = 'new_follower'
    `;
    assert.equal(follows.length, 1);
    assert.equal(outbox.length, 1);
    assert.equal(notifications.length, 1);
  });

  await t.test("3. Se a primeira tentativa falhar na outbox, rollback libera nova tentativa com 1 único evento", async () => {
    const { socialPg, coreSql, socialSql, profileSql } = await setupDatabases();
    await enableOutboxFailure(socialPg);

    await assert.rejects(
      () =>
        socialFollowUser({
          viewerId: "user_alice",
          targetUserId: "user_bob",
          coreSqlOverride: coreSql,
          socialSqlOverride: socialSql,
          profileSqlOverride: profileSql,
        }),
      /simulated_outbox_failure/,
    );

    await disableOutboxFailure(socialPg);
    assert.equal((await socialSql`SELECT * FROM "user_follow"`).length, 0);

    const retryRes = await socialFollowUser({
      viewerId: "user_alice",
      targetUserId: "user_bob",
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
      profileSqlOverride: profileSql,
    });
    assert.equal(retryRes.following, true);
    assert.equal((await socialSql`SELECT * FROM "user_follow"`).length, 1);
    assert.equal((await socialSql`SELECT * FROM "social_outbox_events"`).length, 1);
  });
});

test("Etapa 1.1 — Deduplicação por operationId preserva ciclos legítimos e evita sobrescrita/conflito silencioso", async (t) => {
  await t.test("1. Ciclo público follow -> unfollow -> follow com operationIds distintos não é bloqueado", async () => {
    const { coreSql, socialSql, profileSql } = await setupDatabases();

    await socialFollowUser({
      viewerId: "user_alice",
      targetUserId: "user_bob",
      operationId: "pub-follow-1",
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
      profileSqlOverride: profileSql,
    });
    await socialUnfollowUser({
      viewerId: "user_alice",
      targetUserId: "user_bob",
      operationId: "pub-unfollow-1",
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
    });
    await socialFollowUser({
      viewerId: "user_alice",
      targetUserId: "user_bob",
      operationId: "pub-follow-2",
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
      profileSqlOverride: profileSql,
    });

    const outbox = await socialSql<{ eventType: string; dedupKey: string }>`
      SELECT "eventType", "dedupKey"
      FROM "social_outbox_events"
      ORDER BY "createdAt" ASC, "id" ASC
    `;
    assert.deepEqual(outbox, [
      {
        eventType: "new_follower",
        dedupKey: "follow_public:user_alice:user_bob:op:pub-follow-1",
      },
      {
        eventType: "unfollow",
        dedupKey: "unfollow_relationship:user_alice:user_bob:op:pub-unfollow-1",
      },
      {
        eventType: "new_follower",
        dedupKey: "follow_public:user_alice:user_bob:op:pub-follow-2",
      },
    ]);
  });

  await t.test("2. Retry com mesmo operationId em follow_request é idempotente e não sobrescreve status/attempts/createdAt", async () => {
    const { coreSql, socialSql, profileSql } = await setupDatabases();

    await socialFollowUser({
      viewerId: "user_alice",
      targetUserId: "user_private",
      operationId: "priv-req-1",
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
      profileSqlOverride: profileSql,
    });

    const dedupKey = buildSocialOperationDedupKey({
      operation: "follow_private",
      actorId: "user_alice",
      targetUserId: "user_private",
      operationId: "priv-req-1",
    });
    assert.equal(dedupKey, "follow_private:user_alice:user_private:op:priv-req-1");

    await socialSql`
      UPDATE "social_outbox_events"
      SET "status" = 'processed', "attempts" = 2, "processedAt" = NOW()
      WHERE "dedupKey" = ${dedupKey!}
    `;
    const beforeRetry = await socialSql<{
      id: string;
      status: string;
      attempts: number;
      createdAt: string | Date;
    }>`
      SELECT "id", "status", "attempts", "createdAt"
      FROM "social_outbox_events"
      WHERE "dedupKey" = ${dedupKey!}
    `;

    // Retry da mesma operação com o mesmo operationId
    const retryRes = await socialFollowUser({
      viewerId: "user_alice",
      targetUserId: "user_private",
      operationId: "priv-req-1",
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
      profileSqlOverride: profileSql,
    });
    assert.equal(retryRes.status, "requested");

    const afterRetry = await socialSql<{
      id: string;
      status: string;
      attempts: number;
      createdAt: string | Date;
    }>`
      SELECT "id", "status", "attempts", "createdAt"
      FROM "social_outbox_events"
      WHERE "dedupKey" = ${dedupKey!}
    `;
    assert.equal(afterRetry.length, 1);
    assert.equal(afterRetry[0].id, beforeRetry[0].id);
    assert.equal(afterRetry[0].status, "processed");
    assert.equal(afterRetry[0].attempts, 2);
    assert.equal(
      new Date(afterRetry[0].createdAt).toISOString(),
      new Date(beforeRetry[0].createdAt).toISOString(),
    );
  });

  await t.test("3. Ciclos privados (request -> accept -> remove -> request -> reject -> request -> cancel -> block) funcionam com operationIds distintos", async () => {
    const { coreSql, socialSql, profileSql } = await setupDatabases();

    await socialFollowUser({
      viewerId: "user_alice",
      targetUserId: "user_private",
      operationId: "cycle-1-req",
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
      profileSqlOverride: profileSql,
    });
    await socialAcceptFollowRequest({
      ownerId: "user_private",
      requesterId: "user_alice",
      operationId: "cycle-1-accept",
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
      profileSqlOverride: profileSql,
    });
    await socialRemoveFollower({
      ownerId: "user_private",
      followerId: "user_alice",
      operationId: "cycle-1-remove",
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
    });

    await socialFollowUser({
      viewerId: "user_alice",
      targetUserId: "user_private",
      operationId: "cycle-2-req",
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
      profileSqlOverride: profileSql,
    });
    await socialRejectFollowRequest({
      ownerId: "user_private",
      requesterId: "user_alice",
      operationId: "cycle-2-reject",
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
    });

    await socialFollowUser({
      viewerId: "user_alice",
      targetUserId: "user_private",
      operationId: "cycle-3-req",
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
      profileSqlOverride: profileSql,
    });
    await socialCancelFollowRequest({
      viewerId: "user_alice",
      targetUserId: "user_private",
      operationId: "cycle-3-cancel",
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
    });

    await socialFollowUser({
      viewerId: "user_alice",
      targetUserId: "user_private",
      operationId: "cycle-4-req",
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
      profileSqlOverride: profileSql,
    });
    const blockCleanup = await socialClearFollowRequestsOnBlock({
      blockerId: "user_alice",
      targetUserId: "user_private",
      operationId: "cycle-4-block",
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
    });
    assert.equal(blockCleanup.outgoingCancelled, true);

    const outbox = await socialSql<{ eventType: string; dedupKey: string }>`
      SELECT "eventType", "dedupKey"
      FROM "social_outbox_events"
      ORDER BY "createdAt" ASC, "id" ASC
    `;
    assert.deepEqual(
      outbox.map((row) => [row.eventType, row.dedupKey]),
      [
        ["follow_request", "follow_private:user_alice:user_private:op:cycle-1-req"],
        ["follow_accept", "accept_request:user_private:user_alice:op:cycle-1-accept"],
        ["unfollow", "remove_follower:user_private:user_alice:op:cycle-1-remove"],
        ["follow_request", "follow_private:user_alice:user_private:op:cycle-2-req"],
        ["follow_request_rejected", "reject_request:user_private:user_alice:op:cycle-2-reject"],
        ["follow_request", "follow_private:user_alice:user_private:op:cycle-3-req"],
        ["cancel_request", "cancel_request:user_alice:user_private:op:cycle-3-cancel"],
        ["follow_request", "follow_private:user_alice:user_private:op:cycle-4-req"],
        ["cancel_request", "block_cancel_request:user_alice:user_private:op:cycle-4-block"],
      ],
    );
  });

  await t.test("4. Reuso incompatível de operationId dispara SocialOutboxConflictError e reverte mutação", async () => {
    const { coreSql, socialSql, profileSql } = await setupDatabases();

    const conflictingKey = buildSocialOperationDedupKey({
      operation: "follow_private",
      actorId: "user_alice",
      targetUserId: "user_private",
      operationId: "op-reused-conflict",
    });

    await recordSocialOutboxEvent(socialSql, {
      eventType: "follow_request",
      actorId: "user_alice",
      targetUserId: "user_private",
      payload: { actorName: "Alice Nome Antigo" },
      dedupKey: conflictingKey,
    });

    await assert.rejects(
      () =>
        socialUnfollowUser({
          viewerId: "user_alice",
          targetUserId: "user_private",
          operationId: "op-reused-conflict",
          coreSqlOverride: coreSql,
          socialSqlOverride: socialSql,
        }),
      (err) => err instanceof SocialOutboxConflictError,
    );

    const requests = await socialSql`SELECT * FROM "user_follow_request"`;
    assert.equal(requests.length, 0);
  });
});

test("Etapa 1.2 — Idempotência ponta a ponta, validação de contrato e isolamento (Cenários A–G)", async (t) => {
  const allowGate = async () => ({
    status: "allow" as const,
    trustStatus: "trusted" as const,
    shouldRenewTrust: false,
    redisAvailable: false,
  });

  const makeHttpFollowRequest = (params: {
    body: unknown;
    idempotencyKey?: string;
  }) => {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (params.idempotencyKey !== undefined) {
      headers["Idempotency-Key"] = params.idempotencyKey;
    }
    return new Request("https://hikari.local/api/profile/follow", {
      method: "POST",
      headers,
      body: JSON.stringify(params.body),
    });
  };

  await t.test("Cenário A — Retry idempotente em toda a cadeia (HTTP, execute*, proteção contra replay tardio)", async () => {
    const { coreSql, socialSql, profileSql } = await setupDatabases();

    const resolveAlice = async () => ({ id: "user_alice" }) as any;

    // 1. Retry HTTP em follow público com Idempotency-Key (inclui toggle e explícito)
    const opFollow = createSocialOperationId();
    const res1 = await executeProfileFollowHttpRequest(
      makeHttpFollowRequest({
        body: { targetUserId: "user_bob" },
        idempotencyKey: opFollow,
      }),
      {
        coreSqlOverride: coreSql,
        socialSqlOverride: socialSql,
        profileSqlOverride: profileSql,
        evaluateGate: allowGate,
        resolveUser: resolveAlice,
      },
    );
    assert.equal(res1.status, 200);
    const json1 = await res1.json();
    assert.equal(json1.status, "following");
    assert.equal(json1.following, true);

    const res2 = await executeProfileFollowHttpRequest(
      makeHttpFollowRequest({
        body: { targetUserId: "user_bob" },
        idempotencyKey: opFollow,
      }),
      {
        coreSqlOverride: coreSql,
        socialSqlOverride: socialSql,
        profileSqlOverride: profileSql,
        evaluateGate: allowGate,
        resolveUser: resolveAlice,
      },
    );
    assert.equal(res2.status, 200);
    const json2 = await res2.json();
    assert.equal(json2.status, "following");
    assert.equal(json2.following, true);

    const pubFollows = await socialSql`SELECT * FROM "user_follow"`;
    const pubOutbox = await socialSql<{ dedupKey: string }>`
      SELECT "dedupKey" FROM "social_outbox_events"
    `;
    const pubNotifs = await coreSql`
      SELECT * FROM "notification"
      WHERE "userId" = 'user_bob' AND "actorId" = 'user_alice' AND "type" = 'new_follower'
    `;
    assert.equal(pubFollows.length, 1);
    assert.equal(pubOutbox.length, 1);
    assert.equal(pubOutbox[0].dedupKey, `follow_public:user_alice:user_bob:op:${opFollow}`);
    assert.equal(pubNotifs.length, 1);

    // 2. Retry HTTP em unfollow no modo toggle não ressuscita o vínculo
    const opUnfollow = createSocialOperationId();
    const unfollow1 = await executeProfileFollowHttpRequest(
      makeHttpFollowRequest({
        body: { targetUserId: "user_bob" },
        idempotencyKey: opUnfollow,
      }),
      {
        coreSqlOverride: coreSql,
        socialSqlOverride: socialSql,
        profileSqlOverride: profileSql,
        evaluateGate: allowGate,
        resolveUser: resolveAlice,
      },
    );
    assert.equal(unfollow1.status, 200);
    assert.equal((await unfollow1.json()).following, false);

    const unfollow2 = await executeProfileFollowHttpRequest(
      makeHttpFollowRequest({
        body: { targetUserId: "user_bob" },
        idempotencyKey: opUnfollow,
      }),
      {
        coreSqlOverride: coreSql,
        socialSqlOverride: socialSql,
        profileSqlOverride: profileSql,
        evaluateGate: allowGate,
        resolveUser: resolveAlice,
      },
    );
    assert.equal(unfollow2.status, 200);
    const unfollowJson2 = await unfollow2.json();
    assert.equal(unfollowJson2.status, "none");
    assert.equal(unfollowJson2.following, false);
    assert.equal((await socialSql`SELECT * FROM "user_follow"`).length, 0);

    // 3. Delayed retry do opFollow antigo não ressuscita follow após unfollow legítimo
    await executeFollowUser(coreSql, "user_alice", "user_bob", socialSql, opFollow, profileSql);
    assert.equal((await socialSql`SELECT * FROM "user_follow"`).length, 0);

    // 4. Novo follow legítimo + delayed retry do opUnfollow antigo não apaga o novo follow
    const opFollow2 = createSocialOperationId();
    await executeFollowUser(coreSql, "user_alice", "user_bob", socialSql, opFollow2, profileSql);
    assert.equal((await socialSql`SELECT * FROM "user_follow"`).length, 1);
    await executeUnfollowUser(coreSql, "user_alice", "user_bob", socialSql, opUnfollow);
    assert.equal((await socialSql`SELECT * FROM "user_follow"`).length, 1);
    assert.equal(
      (
        await coreSql`
          SELECT * FROM "notification"
          WHERE "userId" = 'user_bob' AND "actorId" = 'user_alice' AND "type" = 'new_follower'
        `
      ).length,
      1,
    );

    // 5. Retries idempotentes em solicitações privadas (request, accept, reject, cancel, remove, block)
    const opPrivReq1 = "priv-req-retry-01";
    await executeFollowUser(coreSql, "user_alice", "user_private", socialSql, opPrivReq1, profileSql);
    await executeFollowUser(coreSql, "user_alice", "user_private", socialSql, opPrivReq1, profileSql);

    const opAccept1 = "priv-accept-retry-01";
    const acc1 = await executeAcceptFollowRequest(
      coreSql,
      "user_private",
      "user_alice",
      socialSql,
      opAccept1,
      profileSql,
    );
    const acc2 = await executeAcceptFollowRequest(
      coreSql,
      "user_private",
      "user_alice",
      socialSql,
      opAccept1,
      profileSql,
    );
    assert.equal(acc1.success, true);
    assert.equal(acc2.success, true);

    const opRemove1 = "priv-remove-retry-01";
    const rem1 = await executeRemoveFollower(
      coreSql,
      "user_private",
      "user_alice",
      socialSql,
      opRemove1,
    );
    const rem2 = await executeRemoveFollower(
      coreSql,
      "user_private",
      "user_alice",
      socialSql,
      opRemove1,
    );
    assert.equal(rem1.removed, true);
    assert.equal(rem2.removed, true);

    const opPrivReq2 = "priv-req-retry-02";
    await executeFollowUser(coreSql, "user_alice", "user_private", socialSql, opPrivReq2, profileSql);
    const opReject1 = "priv-reject-retry-01";
    await executeRejectFollowRequest(
      coreSql,
      "user_private",
      "user_alice",
      socialSql,
      opReject1,
    );
    await executeRejectFollowRequest(
      coreSql,
      "user_private",
      "user_alice",
      socialSql,
      opReject1,
    );

    const opPrivReq3 = "priv-req-retry-03";
    await executeFollowUser(coreSql, "user_alice", "user_private", socialSql, opPrivReq3, profileSql);
    const opCancel1 = "priv-cancel-retry-01";
    await executeCancelFollowRequest(
      coreSql,
      "user_alice",
      "user_private",
      socialSql,
      opCancel1,
    );
    await executeCancelFollowRequest(
      coreSql,
      "user_alice",
      "user_private",
      socialSql,
      opCancel1,
    );

    const opPrivReq4 = "priv-req-retry-04";
    await executeFollowUser(coreSql, "user_alice", "user_private", socialSql, opPrivReq4, profileSql);
    const opBlock1 = "priv-block-retry-01";
    await executeBlockUser(coreSql, "user_alice", "user_private", socialSql, opBlock1);
    await executeBlockUser(coreSql, "user_alice", "user_private", socialSql, opBlock1);

    const blockCancelOutbox = await socialSql`
      SELECT * FROM "social_outbox_events"
      WHERE "dedupKey" = 'block_cancel_request:user_alice:user_private:op:priv-block-retry-01'
    `;
    assert.equal(blockCancelOutbox.length, 1);
  });

  await t.test("Cenário B — Transições legítimas X -> Y -> Z com novos operationIds", async () => {
    const { coreSql, socialSql, profileSql } = await setupDatabases();
    const resolveAlice = async () => ({ id: "user_alice" }) as any;

    const opX = createSocialOperationId();
    const opY = createSocialOperationId();
    const opZ = createSocialOperationId();

    const rX = await executeProfileFollowHttpRequest(
      makeHttpFollowRequest({
        body: { targetUserId: "user_bob", action: "follow" },
        idempotencyKey: opX,
      }),
      {
        coreSqlOverride: coreSql,
        socialSqlOverride: socialSql,
        profileSqlOverride: profileSql,
        evaluateGate: allowGate,
        resolveUser: resolveAlice,
      },
    );
    const rY = await executeProfileFollowHttpRequest(
      makeHttpFollowRequest({
        body: { targetUserId: "user_bob", action: "unfollow" },
        idempotencyKey: opY,
      }),
      {
        coreSqlOverride: coreSql,
        socialSqlOverride: socialSql,
        profileSqlOverride: profileSql,
        evaluateGate: allowGate,
        resolveUser: resolveAlice,
      },
    );
    const rZ = await executeProfileFollowHttpRequest(
      makeHttpFollowRequest({
        body: { targetUserId: "user_bob", action: "follow" },
        idempotencyKey: opZ,
      }),
      {
        coreSqlOverride: coreSql,
        socialSqlOverride: socialSql,
        profileSqlOverride: profileSql,
        evaluateGate: allowGate,
        resolveUser: resolveAlice,
      },
    );

    assert.equal(rX.status, 200);
    assert.equal(rY.status, 200);
    assert.equal(rZ.status, 200);
    assert.equal((await rZ.json()).following, true);

    const outbox = await socialSql<{ eventType: string; dedupKey: string }>`
      SELECT "eventType", "dedupKey"
      FROM "social_outbox_events"
      ORDER BY "createdAt" ASC, "id" ASC
    `;
    assert.deepEqual(outbox, [
      { eventType: "new_follower", dedupKey: `follow_public:user_alice:user_bob:op:${opX}` },
      { eventType: "unfollow", dedupKey: `unfollow_relationship:user_alice:user_bob:op:${opY}` },
      { eventType: "new_follower", dedupKey: `follow_public:user_alice:user_bob:op:${opZ}` },
    ]);

    // Ciclo block -> unblock -> re-block com operationIds distintos
    await executeFollowUser(coreSql, "user_alice", "user_private", socialSql, "req-before-block-1", profileSql);
    await executeBlockUser(coreSql, "user_alice", "user_private", socialSql, "block-cycle-op-01");
    await executeUnblockUser(coreSql, "user_alice", "user_private");
    await executeFollowUser(coreSql, "user_alice", "user_private", socialSql, "req-before-block-2", profileSql);
    await executeBlockUser(coreSql, "user_alice", "user_private", socialSql, "block-cycle-op-02");

    const blockEvents = await socialSql<{ dedupKey: string }>`
      SELECT "dedupKey"
      FROM "social_outbox_events"
      WHERE "dedupKey" LIKE 'block_cancel_request:%'
      ORDER BY "createdAt" ASC
    `;
    assert.deepEqual(blockEvents, [
      { dedupKey: "block_cancel_request:user_alice:user_private:op:block-cycle-op-01" },
      { dedupKey: "block_cancel_request:user_alice:user_private:op:block-cycle-op-02" },
    ]);
  });

  await t.test("Cenário C — Concorrência com mesmo operationId e conflito 409/rollback em reuso incompatível", async () => {
    const { coreSql, socialSql, profileSql } = await setupDatabases();
    const resolveAlice = async () => ({ id: "user_alice" }) as any;

    const concurrentOp = createSocialOperationId();
    const [httpA, httpB] = await Promise.all([
      executeProfileFollowHttpRequest(
        makeHttpFollowRequest({
          body: { targetUserId: "user_bob", action: "follow" },
          idempotencyKey: concurrentOp,
        }),
        {
          coreSqlOverride: coreSql,
          socialSqlOverride: socialSql,
          profileSqlOverride: profileSql,
        evaluateGate: allowGate,
          resolveUser: resolveAlice,
        },
      ),
      executeProfileFollowHttpRequest(
        makeHttpFollowRequest({
          body: { targetUserId: "user_bob", action: "follow" },
          idempotencyKey: concurrentOp,
        }),
        {
          coreSqlOverride: coreSql,
          socialSqlOverride: socialSql,
          profileSqlOverride: profileSql,
        evaluateGate: allowGate,
          resolveUser: resolveAlice,
        },
      ),
    ]);

    assert.equal(httpA.status, 200);
    assert.equal(httpB.status, 200);
    assert.equal((await socialSql`SELECT * FROM "user_follow"`).length, 1);
    assert.equal((await socialSql`SELECT * FROM "social_outbox_events"`).length, 1);
    assert.equal((await coreSql`SELECT * FROM "notification"`).length, 1);

    // Reuso incompatível do mesmo Idempotency-Key para outra ação (unfollow) -> 409 Conflict
    const conflictActionRes = await executeProfileFollowHttpRequest(
      makeHttpFollowRequest({
        body: { targetUserId: "user_bob", action: "unfollow" },
        idempotencyKey: concurrentOp,
      }),
      {
        coreSqlOverride: coreSql,
        socialSqlOverride: socialSql,
        profileSqlOverride: profileSql,
        evaluateGate: allowGate,
        resolveUser: resolveAlice,
      },
    );
    assert.equal(conflictActionRes.status, 409);
    assert.equal((await socialSql`SELECT * FROM "user_follow"`).length, 1);

    // Reuso incompatível do mesmo Idempotency-Key para outro alvo -> 409 Conflict
    const conflictTargetRes = await executeProfileFollowHttpRequest(
      makeHttpFollowRequest({
        body: { targetUserId: "user_private", action: "follow" },
        idempotencyKey: concurrentOp,
      }),
      {
        coreSqlOverride: coreSql,
        socialSqlOverride: socialSql,
        profileSqlOverride: profileSql,
        evaluateGate: allowGate,
        resolveUser: resolveAlice,
      },
    );
    assert.equal(conflictTargetRes.status, 409);
    assert.equal((await socialSql`SELECT * FROM "user_follow_request"`).length, 0);

    // Reuso incompatível na outbox (payload diferente para mesma dedupKey) reverte mutação atômica
    const conflictKey = buildSocialOperationDedupKey({
      operation: "follow_private",
      actorId: "user_alice",
      targetUserId: "user_private",
      operationId: "conflict-rollback-01",
    });
    await recordSocialOutboxEvent(socialSql, {
      eventType: "follow_request",
      actorId: "user_alice",
      targetUserId: "user_private",
      payload: { actorName: "Outro Nome" },
      dedupKey: conflictKey,
    });

    await assert.rejects(
      () =>
        executeUnfollowUser(
          coreSql,
          "user_alice",
          "user_private",
          socialSql,
          "conflict-rollback-01",
        ),
      (err) => err instanceof SocialOutboxConflictError,
    );
    assert.equal((await socialSql`SELECT * FROM "user_follow_request"`).length, 0);
  });

  await t.test("Cenário D — Identificadores inválidos são rejeitados antes de tocar os bancos e chaves válidas não são mutadas", async () => {
    const { coreSql, socialSql, profileSql } = await setupDatabases();
    const resolveAlice = async () => ({ id: "user_alice" }) as any;

    const invalidInputs: unknown[] = [
      "",
      "   ",
      "short7",
      "a".repeat(129),
      "op with spaces",
      "op/with/slash",
      "op,with,comma",
      "  padded-op-1234  ",
      "+leading-plus",
      null,
      12345678,
    ];

    for (const invalid of invalidInputs) {
      assert.throws(
        () => validateSocialOperationId(invalid, "operationId"),
        (err) => err instanceof SocialOperationIdValidationError,
      );
      assert.throws(() =>
        followTargetSchema.parse({ targetUserId: "user_bob", operationId: invalid }),
      );
      assert.throws(() =>
        followRequestActionSchema.parse({ requesterId: "user_bob", operationId: invalid }),
      );
      assert.throws(() =>
        removeFollowerSchema.parse({ followerId: "user_bob", operationId: invalid }),
      );
      assert.throws(() =>
        blockTargetSchema.parse({ targetUserId: "user_bob", operationId: invalid }),
      );
      await assert.rejects(
        () =>
          executeFollowUser(
            coreSql,
            "user_alice",
            "user_bob",
            socialSql,
            invalid as string,
            profileSql,
          ),
        (err) => err instanceof SocialOperationIdValidationError,
      );
      await assert.rejects(
        () =>
          executeBlockUser(
            coreSql,
            "user_alice",
            "user_bob",
            socialSql,
            invalid as string,
          ),
        (err) => err instanceof SocialOperationIdValidationError,
      );
    }

    const invalidHeaders = ["", "   ", "curto", "a".repeat(129), "k1, k2-valid"];
    for (const headerVal of invalidHeaders) {
      const res = await executeProfileFollowHttpRequest(
        makeHttpFollowRequest({
          body: { targetUserId: "user_bob", action: "follow" },
          idempotencyKey: headerVal,
        }),
        {
          coreSqlOverride: coreSql,
          socialSqlOverride: socialSql,
          profileSqlOverride: profileSql,
        evaluateGate: allowGate,
          resolveUser: resolveAlice,
        },
      );
      assert.equal(res.status, 400);
    }

    // Nenhuma mutação ou evento foi persistido no CORE ou SOCIAL
    assert.equal((await coreSql`SELECT * FROM "user_block"`).length, 0);
    assert.equal((await socialSql`SELECT * FROM "user_follow"`).length, 0);
    assert.equal((await socialSql`SELECT * FROM "social_outbox_events"`).length, 0);

    // Chave válida com caracteres especiais permitidos não é mutada
    const exactValidKey = "Valid.Key_01:abc-9";
    const okRes = await executeProfileFollowHttpRequest(
      makeHttpFollowRequest({
        body: { targetUserId: "user_bob", action: "follow" },
        idempotencyKey: exactValidKey,
      }),
      {
        coreSqlOverride: coreSql,
        socialSqlOverride: socialSql,
        profileSqlOverride: profileSql,
        evaluateGate: allowGate,
        resolveUser: resolveAlice,
      },
    );
    assert.equal(okRes.status, 200);
    const saved = await socialSql<{ dedupKey: string }>`
      SELECT "dedupKey" FROM "social_outbox_events"
    `;
    assert.equal(saved[0].dedupKey, `follow_public:user_alice:user_bob:op:${exactValidKey}`);
  });

  await t.test("Cenário E — Isolamento entre usuários e identidade exclusivamente pela sessão", async () => {
    const { coreSql, socialSql, profileSql } = await setupDatabases();
    const sharedClientOpId = "shared-client-op-01";

    // Spoof de actorId no body HTTP é ignorado; identidade vem de resolveUser (user_alice)
    const aliceRes = await executeProfileFollowHttpRequest(
      makeHttpFollowRequest({
        body: {
          targetUserId: "user_bob",
          actorId: "user_private",
          viewerId: "user_private",
          action: "follow",
        },
        idempotencyKey: sharedClientOpId,
      }),
      {
        coreSqlOverride: coreSql,
        socialSqlOverride: socialSql,
        profileSqlOverride: profileSql,
        evaluateGate: allowGate,
        resolveUser: async () => ({ id: "user_alice" }) as any,
      },
    );
    assert.equal(aliceRes.status, 200);

    // Outro usuário (user_private) usando o MESMO operationId contra o mesmo alvo não colide
    const privateUserRes = await executeProfileFollowHttpRequest(
      makeHttpFollowRequest({
        body: { targetUserId: "user_bob", action: "follow" },
        idempotencyKey: sharedClientOpId,
      }),
      {
        coreSqlOverride: coreSql,
        socialSqlOverride: socialSql,
        profileSqlOverride: profileSql,
        evaluateGate: allowGate,
        resolveUser: async () => ({ id: "user_private" }) as any,
      },
    );
    assert.equal(privateUserRes.status, 200);

    const outbox = await socialSql<{ actorId: string; dedupKey: string }>`
      SELECT "actorId", "dedupKey"
      FROM "social_outbox_events"
      ORDER BY "actorId" ASC
    `;
    assert.deepEqual(outbox, [
      {
        actorId: "user_alice",
        dedupKey: `follow_public:user_alice:user_bob:op:${sharedClientOpId}`,
      },
      {
        actorId: "user_private",
        dedupKey: `follow_public:user_private:user_bob:op:${sharedClientOpId}`,
      },
    ]);
  });

  await t.test("Cenário F — Compatibilidade integral com chamadores legados sem operationId / Idempotency-Key", async () => {
    const { coreSql, socialSql, profileSql } = await setupDatabases();
    const resolveAlice = async () => ({ id: "user_alice" }) as any;

    // HTTP sem Idempotency-Key
    const legacyHttp = await executeProfileFollowHttpRequest(
      makeHttpFollowRequest({ body: { targetUserId: "user_bob" } }),
      {
        coreSqlOverride: coreSql,
        socialSqlOverride: socialSql,
        profileSqlOverride: profileSql,
        evaluateGate: allowGate,
        resolveUser: resolveAlice,
      },
    );
    assert.equal(legacyHttp.status, 200);
    assert.equal((await legacyHttp.json()).following, true);

    // Chamadores execute* com 3 ou 4 argumentos legados (sem operationId)
    await executeUnfollowUser(coreSql, "user_alice", "user_bob", socialSql);
    await executeFollowUser(coreSql, "user_alice", "user_private", socialSql, undefined, profileSql);
    await executeCancelFollowRequest(coreSql, "user_alice", "user_private", socialSql);
    await executeFollowUser(coreSql, "user_alice", "user_private", socialSql, undefined, profileSql);
    await executeAcceptFollowRequest(coreSql, "user_private", "user_alice", socialSql, undefined, profileSql);
    await executeRemoveFollower(coreSql, "user_private", "user_alice", socialSql);
    await executeFollowUser(coreSql, "user_alice", "user_private", socialSql, undefined, profileSql);
    await executeRejectFollowRequest(coreSql, "user_private", "user_alice", socialSql);
    await executeFollowUser(coreSql, "user_alice", "user_private", socialSql, undefined, profileSql);
    await executeBlockUser(coreSql, "user_alice", "user_private", socialSql);

    const outbox = await socialSql<{ dedupKey: string }>`
      SELECT "dedupKey" FROM "social_outbox_events"
    `;
    assert.equal(outbox.length, 11);
    for (const row of outbox) {
      assert.equal(row.dedupKey.includes(":op:"), false);
    }
  });

  await t.test("Cenário G — Propagação na fronteira HTTP e nos validadores de Server Function até outbox e notificações", async () => {
    const { coreSql, socialSql, profileSql } = await setupDatabases();

    // 1. Fronteira Server Function (validator Zod + execute*) para solicitação privada e aceite
    const followPayload = followTargetSchema.parse({
      targetUserId: "user_private",
      operationId: "srvfn-follow-req-01",
    });
    await executeFollowUser(
      coreSql,
      "user_alice",
      followPayload.targetUserId,
      socialSql,
      followPayload.operationId,
      profileSql,
    );

    const acceptPayload = followRequestActionSchema.parse({
      requesterId: "user_alice",
      operationId: "srvfn-accept-req-01",
    });
    await executeAcceptFollowRequest(
      coreSql,
      "user_private",
      acceptPayload.requesterId,
      socialSql,
      acceptPayload.operationId,
      profileSql,
    );

    const removePayload = removeFollowerSchema.parse({
      followerId: "user_alice",
      operationId: "srvfn-remove-fol-01",
    });
    await executeRemoveFollower(
      coreSql,
      "user_private",
      removePayload.followerId,
      socialSql,
      removePayload.operationId,
    );

    // 2. Fronteira HTTP real (Request com Idempotency-Key -> outbox -> notification no CORE)
    const httpOp = "http-boundary-op-01";
    const httpRes = await executeProfileFollowHttpRequest(
      makeHttpFollowRequest({
        body: { targetUserId: "user_bob", action: "follow" },
        idempotencyKey: httpOp,
      }),
      {
        coreSqlOverride: coreSql,
        socialSqlOverride: socialSql,
        profileSqlOverride: profileSql,
        evaluateGate: allowGate,
        resolveUser: async () => ({ id: "user_alice" }) as any,
      },
    );
    assert.equal(httpRes.status, 200);

    const blockPayload = blockTargetSchema.parse({
      targetUserId: "user_private",
      operationId: "srvfn-block-op-01",
    });
    await executeFollowUser(
      coreSql,
      "user_alice",
      "user_private",
      socialSql,
      "srvfn-follow-req-02",
      profileSql,
    );
    await executeBlockUser(
      coreSql,
      "user_alice",
      blockPayload.targetUserId,
      socialSql,
      blockPayload.operationId,
    );

    const outbox = await socialSql<{ eventType: string; dedupKey: string; status: string }>`
      SELECT "eventType", "dedupKey", "status"
      FROM "social_outbox_events"
      ORDER BY "createdAt" ASC, "id" ASC
    `;
    assert.deepEqual(
      outbox.map((row) => [row.eventType, row.dedupKey, row.status]),
      [
        ["follow_request", "follow_private:user_alice:user_private:op:srvfn-follow-req-01", "processed"],
        ["follow_accept", "accept_request:user_private:user_alice:op:srvfn-accept-req-01", "processed"],
        ["unfollow", "remove_follower:user_private:user_alice:op:srvfn-remove-fol-01", "processed"],
        ["new_follower", "follow_public:user_alice:user_bob:op:http-boundary-op-01", "processed"],
        ["follow_request", "follow_private:user_alice:user_private:op:srvfn-follow-req-02", "processed"],
        ["cancel_request", "block_cancel_request:user_alice:user_private:op:srvfn-block-op-01", "processed"],
      ],
    );

    const bobNotifs = await coreSql<{ type: string; actorId: string }>`
      SELECT "type", "actorId"
      FROM "notification"
      WHERE "userId" = 'user_bob'
    `;
    assert.deepEqual(bobNotifs, [{ type: "new_follower", actorId: "user_alice" }]);
  });
});

test("Etapa 2C-R — Integração completa das 8 operações no Social Ledger, dual-aggregate, no-ops, rollback, idempotência e CORE block outbox", async (t) => {
  const allowGate = async () => ({
    status: "allow" as const,
    trustStatus: "trusted" as const,
    shouldRenewTrust: false,
    redisAvailable: false,
  });

  await t.test("1. Todas as 8 operações gravam eventos exatos no ledger, versionam agregados e mantêm cadeia global íntegra", async () => {
    const { coreSql, socialSql, profileSql } = await setupDatabases();

    // (1) follow_public: alice -> bob
    await socialFollowUser({
      viewerId: "user_alice",
      targetUserId: "user_bob",
      operationId: "op-2cr-follow-pub",
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
      profileSqlOverride: profileSql,
    });

    // (3) unfollow (from public follow): alice -> bob
    await socialUnfollowUser({
      viewerId: "user_alice",
      targetUserId: "user_bob",
      operationId: "op-2cr-unfollow-pub",
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
    });

    // (2) follow_private: alice -> private
    await socialFollowUser({
      viewerId: "user_alice",
      targetUserId: "user_private",
      operationId: "op-2cr-follow-priv-1",
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
      profileSqlOverride: profileSql,
    });

    // (4) cancel_request: alice -> private
    await socialCancelFollowRequest({
      viewerId: "user_alice",
      targetUserId: "user_private",
      operationId: "op-2cr-cancel-1",
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
    });

    // (5) follow_private + accept_request (dual-aggregate: rel:user_private:user_alice e rel:user_alice:user_private)
    await socialFollowUser({
      viewerId: "user_alice",
      targetUserId: "user_private",
      operationId: "op-2cr-follow-priv-2",
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
      profileSqlOverride: profileSql,
    });
    await socialAcceptFollowRequest({
      ownerId: "user_private",
      requesterId: "user_alice",
      operationId: "op-2cr-accept-1",
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
      profileSqlOverride: profileSql,
    });

    // (7) remove_follower: private removes alice
    await socialRemoveFollower({
      ownerId: "user_private",
      followerId: "user_alice",
      operationId: "op-2cr-remove-1",
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
    });

    // (6) follow_private + reject_request
    await socialFollowUser({
      viewerId: "user_alice",
      targetUserId: "user_private",
      operationId: "op-2cr-follow-priv-3",
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
      profileSqlOverride: profileSql,
    });
    await socialRejectFollowRequest({
      ownerId: "user_private",
      requesterId: "user_alice",
      operationId: "op-2cr-reject-1",
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
    });

    // (8) follow_private both directions + block_cleanup (with CORE block outbox)
    await socialFollowUser({
      viewerId: "user_alice",
      targetUserId: "user_private",
      operationId: "op-2cr-follow-priv-4",
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
      profileSqlOverride: profileSql,
    });
    await socialSql`
      INSERT INTO "user_follow_request" ("requesterId", "targetId", "status")
      VALUES ('user_private', 'user_alice', 'pending')
    `;
    await executeBlockUser(
      coreSql,
      "user_alice",
      "user_private",
      socialSql,
      "op-2cr-block-1",
    );

    const ledgerEvents = await socialSql<{
      eventType: string;
      actorId: string;
      targetUserId: string;
      aggregateId: string;
      aggregateVersion: number;
      eventSeq: number;
    }>`
      SELECT "eventType", "actorId", "targetUserId", "aggregateId", "aggregateVersion", "eventSeq"
      FROM "social_ledger_events"
      ORDER BY "id" ASC
    `;

    assert.deepEqual(ledgerEvents, [
      {
        eventType: "follow_created",
        actorId: "user_alice",
        targetUserId: "user_bob",
        aggregateId: "rel:user_alice:user_bob",
        aggregateVersion: 1,
        eventSeq: 0,
      },
      {
        eventType: "follow_removed",
        actorId: "user_alice",
        targetUserId: "user_bob",
        aggregateId: "rel:user_alice:user_bob",
        aggregateVersion: 2,
        eventSeq: 0,
      },
      {
        eventType: "follow_requested",
        actorId: "user_alice",
        targetUserId: "user_private",
        aggregateId: "rel:user_alice:user_private",
        aggregateVersion: 1,
        eventSeq: 0,
      },
      {
        eventType: "follow_request_cancelled",
        actorId: "user_alice",
        targetUserId: "user_private",
        aggregateId: "rel:user_alice:user_private",
        aggregateVersion: 2,
        eventSeq: 0,
      },
      {
        eventType: "follow_requested",
        actorId: "user_alice",
        targetUserId: "user_private",
        aggregateId: "rel:user_alice:user_private",
        aggregateVersion: 3,
        eventSeq: 0,
      },
      {
        eventType: "follow_request_accepted",
        actorId: "user_private",
        targetUserId: "user_alice",
        aggregateId: "rel:user_private:user_alice",
        aggregateVersion: 1,
        eventSeq: 0,
      },
      {
        eventType: "follow_created",
        actorId: "user_alice",
        targetUserId: "user_private",
        aggregateId: "rel:user_alice:user_private",
        aggregateVersion: 4,
        eventSeq: 0,
      },
      {
        eventType: "follower_removed",
        actorId: "user_private",
        targetUserId: "user_alice",
        aggregateId: "rel:user_alice:user_private",
        aggregateVersion: 5,
        eventSeq: 0,
      },
      {
        eventType: "follow_requested",
        actorId: "user_alice",
        targetUserId: "user_private",
        aggregateId: "rel:user_alice:user_private",
        aggregateVersion: 6,
        eventSeq: 0,
      },
      {
        eventType: "follow_request_rejected",
        actorId: "user_private",
        targetUserId: "user_alice",
        aggregateId: "rel:user_alice:user_private",
        aggregateVersion: 7,
        eventSeq: 0,
      },
      {
        eventType: "follow_requested",
        actorId: "user_alice",
        targetUserId: "user_private",
        aggregateId: "rel:user_alice:user_private",
        aggregateVersion: 8,
        eventSeq: 0,
      },
      {
        eventType: "follow_request_cancelled",
        actorId: "user_alice",
        targetUserId: "user_private",
        aggregateId: "rel:user_alice:user_private",
        aggregateVersion: 9,
        eventSeq: 0,
      },
      {
        eventType: "follow_request_rejected",
        actorId: "user_alice",
        targetUserId: "user_private",
        aggregateId: "rel:user_private:user_alice",
        aggregateVersion: 2,
        eventSeq: 0,
      },
    ]);

    const integrity = await verifyGlobalLedgerIntegrity(socialSql);
    assert.equal(integrity.valid, true);
    assert.equal(integrity.totalEvents, 13);

    const coreOutbox = await coreSql<{ status: string; blockGeneration: number }>`
      SELECT "status", "blockGeneration"
      FROM "core_social_outbox_events"
    `;
    assert.equal(coreOutbox.length, 1);
    assert.equal(coreOutbox[0].status, "processed");
    assert.equal(Number(coreOutbox[0].blockGeneration), 1);
  });

  await t.test("2. No-op não grava eventos fantasmas nem incrementa versão, mas grava social_operations para replay/409", async () => {
    const { coreSql, socialSql, profileSql } = await setupDatabases();

    // Unfollow sem vínculo prévio -> no-op
    const resNoOpUnfollow = await socialUnfollowUser({
      viewerId: "user_alice",
      targetUserId: "user_bob",
      operationId: "op-noop-unfollow-1",
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
    });
    assert.equal(resNoOpUnfollow.status, "none");
    assert.equal((await socialSql`SELECT * FROM "social_ledger_events"`).length, 0);
    assert.equal((await socialSql`SELECT * FROM "social_outbox_events"`).length, 0);

    // Retry mesmo operationId -> replay sem erro e sem escrita
    const replayUnfollow = await socialUnfollowUser({
      viewerId: "user_alice",
      targetUserId: "user_bob",
      operationId: "op-noop-unfollow-1",
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
    });
    assert.equal(replayUnfollow.replayed, true);

    // Reuso da chave de no-op para outro destinatário ou ação -> 409 via HTTP e via mutação
    const conflictHttp = await executeProfileFollowHttpRequest(
      new Request("http://localhost/api/profile/follow", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": "op-noop-unfollow-1",
        },
        body: JSON.stringify({ targetUserId: "user_private", action: "unfollow" }),
      }),
      {
        coreSqlOverride: coreSql,
        socialSqlOverride: socialSql,
        profileSqlOverride: profileSql,
        evaluateGate: allowGate,
        resolveUser: async () => ({ id: "user_alice" }) as any,
      },
    );
    assert.equal(conflictHttp.status, 409);

    // Toggle replay para no-op follow preservado
    await socialFollowUser({
      viewerId: "user_alice",
      targetUserId: "user_bob",
      operationId: "op-initial-follow",
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
      profileSqlOverride: profileSql,
    });
    const noopHttp1 = await executeProfileFollowHttpRequest(
      new Request("http://localhost/api/profile/follow", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": "op-noop-follow-http",
        },
        body: JSON.stringify({ targetUserId: "user_bob", action: "follow" }),
      }),
      {
        coreSqlOverride: coreSql,
        socialSqlOverride: socialSql,
        profileSqlOverride: profileSql,
        evaluateGate: allowGate,
        resolveUser: async () => ({ id: "user_alice" }) as any,
      },
    );
    assert.equal(noopHttp1.status, 200);
    const noopHttpRetry = await executeProfileFollowHttpRequest(
      new Request("http://localhost/api/profile/follow", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": "op-noop-follow-http",
        },
        body: JSON.stringify({ targetUserId: "user_bob" }),
      }),
      {
        coreSqlOverride: coreSql,
        socialSqlOverride: socialSql,
        profileSqlOverride: profileSql,
        evaluateGate: allowGate,
        resolveUser: async () => ({ id: "user_alice" }) as any,
      },
    );
    assert.equal(noopHttpRetry.status, 200);
    const noopRetryJson = await noopHttpRetry.json();
    assert.equal(noopRetryJson.following, true);

    // Apenas 1 evento no ledger (do follow inicial)
    assert.equal((await socialSql`SELECT * FROM "social_ledger_events"`).length, 1);

    // Unfollow composto (follow ativo + solicitação pendente residual) emite 2 eventos na mesma versão com eventSeq 0 e 1
    await socialSql`
      INSERT INTO "user_follow_request" ("requesterId", "targetId", "status")
      VALUES ('user_alice', 'user_bob', 'pending')
    `;
    await socialUnfollowUser({
      viewerId: "user_alice",
      targetUserId: "user_bob",
      operationId: "op-multi-event-unfollow",
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
    });
    const aliceBobEvents = await socialSql<{
      eventType: string;
      aggregateVersion: number;
      eventSeq: number;
    }>`
      SELECT "eventType", "aggregateVersion", "eventSeq"
      FROM "social_ledger_events"
      WHERE "aggregateId" = 'rel:user_alice:user_bob'
      ORDER BY "id" ASC
    `;
    assert.deepEqual(aliceBobEvents, [
      { eventType: "follow_created", aggregateVersion: 1, eventSeq: 0 },
      { eventType: "follow_removed", aggregateVersion: 2, eventSeq: 0 },
      { eventType: "follow_request_cancelled", aggregateVersion: 2, eventSeq: 1 },
    ]);
    assert.equal((await verifyAggregateLedgerChain(socialSql, "rel:user_alice:user_bob")).valid, true);
  });

  await t.test("3. Falha no ledger ou na outbox reverte TODAS as tabelas atomically sem deixar social_operations pendente ou órfã", async () => {
    const { socialPg, coreSql, socialSql, profileSql } = await setupDatabases();

    await socialPg.exec(`
      CREATE OR REPLACE FUNCTION fail_ledger_insert_trigger()
      RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'simulated_ledger_failure';
      END;
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER trg_fail_ledger_insert
      BEFORE INSERT ON "social_ledger_events"
      FOR EACH ROW EXECUTE FUNCTION fail_ledger_insert_trigger();
    `);

    await assert.rejects(
      () =>
        socialFollowUser({
          viewerId: "user_alice",
          targetUserId: "user_bob",
          operationId: "op-fail-ledger-1",
          coreSqlOverride: coreSql,
          socialSqlOverride: socialSql,
          profileSqlOverride: profileSql,
        }),
      /simulated_ledger_failure/,
    );

    await socialPg.exec(`DROP TRIGGER trg_fail_ledger_insert ON "social_ledger_events"`);

    assert.equal((await socialSql`SELECT * FROM "user_follow"`).length, 0);
    assert.equal((await socialSql`SELECT * FROM "social_outbox_events"`).length, 0);
    assert.equal((await socialSql`SELECT * FROM "social_ledger_events"`).length, 0);
    assert.equal((await socialSql`SELECT * FROM "social_aggregate_manifests"`).length, 0);
    assert.equal(
      (
        await socialSql`
          SELECT * FROM "social_operations"
          WHERE "operationId" = ${deriveScopedLedgerOperationId("user_alice", "op-fail-ledger-1")}
        `
      ).length,
      0,
    );
    const aggVersAfterLedgerFail = await socialSql<{ currentVersion: number }>`
      SELECT "currentVersion" FROM "social_aggregate_versions"
    `;
    assert.equal(aggVersAfterLedgerFail.length, 0);

    // Agora falha DEPOIS do ledger (na outbox): também deve reverter ledger, versão, manifesto e operation!
    await enableOutboxFailure(socialPg);
    await assert.rejects(
      () =>
        socialFollowUser({
          viewerId: "user_alice",
          targetUserId: "user_bob",
          operationId: "op-fail-outbox-2",
          coreSqlOverride: coreSql,
          socialSqlOverride: socialSql,
          profileSqlOverride: profileSql,
        }),
      /simulated_outbox_failure/,
    );
    await disableOutboxFailure(socialPg);

    assert.equal((await socialSql`SELECT * FROM "user_follow"`).length, 0);
    assert.equal((await socialSql`SELECT * FROM "social_ledger_events"`).length, 0);
    assert.equal((await socialSql`SELECT * FROM "social_aggregate_manifests"`).length, 0);
    assert.equal((await socialSql`SELECT * FROM "social_operations"`).length, 0);
    assert.equal((await socialSql`SELECT * FROM "social_aggregate_versions"`).length, 0);
  });

  await t.test("4. Outbox durável CORE -> SOCIAL: falha parcial, worker retry, reconciliação e proteção contra block -> unblock -> re-block tardio", async () => {
    const { corePg, socialPg, coreSql, socialSql, profileSql } = await setupDatabases();

    // Cenário 4A: Falha parcial no bloqueio (CORE persiste bloqueio + outbox; SOCIAL falha temporariamente)
    await socialFollowUser({
      viewerId: "user_alice",
      targetUserId: "user_private",
      operationId: "op-partial-req-1",
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
      profileSqlOverride: profileSql,
    });
    await enableOutboxFailure(socialPg);

    await assert.rejects(
      () =>
        executeBlockUser(
          coreSql,
          "user_alice",
          "user_private",
          socialSql,
          "op-partial-block-1",
        ),
      /simulated_outbox_failure/,
    );
    await disableOutboxFailure(socialPg);

    // CORE já possui user_block e core_social_outbox_events pendente com attempts=1
    const coreOutboxPending = await coreSql<{ status: string; attempts: number; blockGeneration: number }>`
      SELECT "status", "attempts", "blockGeneration" FROM "core_social_outbox_events"
    `;
    assert.equal(coreOutboxPending.length, 1);
    assert.equal(coreOutboxPending[0].status, "pending");
    assert.equal(Number(coreOutboxPending[0].attempts), 1);
    assert.equal(Number(coreOutboxPending[0].blockGeneration), 1);

    // Simular vencimento do backoff para que o worker de cron reprocesse agora
    await corePg.exec(`UPDATE "core_social_outbox_events" SET "nextAttemptAt" = NOW() - INTERVAL '1 second'`);
    const batch = await processCoreBlockOutboxBatch({
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
    });
    assert.equal(batch.processed, 1);
    assert.equal(batch.failed, 0);

    const reqRemaining = await socialSql`SELECT * FROM "user_follow_request"`;
    assert.equal(reqRemaining.length, 0);

    const reconciliation = await reconcileCoreBlockOutbox({
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
    });
    assert.equal(reconciliation.inSync, true);

    // Cenário 4B: block (gen 1 atrasado) -> unblock -> nova request -> retry tardio do block gen 1 é ignorado como obsoleto!
    await executeUnblockUser(coreSql, "user_alice", "user_private");

    // Bloqueio 2 é gravado no CORE SEM despachar ainda (simulando worker atrasado do bloqueio 1 antes de unblock,
    // ou evento antigo gen 1 chegando após unblock + nova solicitação)
    const { event: gen2Event } = await recordCoreBlockWithOutboxInCoreTx(coreSql, {
      blockerId: "user_alice",
      targetId: "user_private",
      operationId: "op-gen2-block",
    });
    assert.equal(Number(gen2Event.blockGeneration), 2);
    await dispatchCoreBlockOutboxEventById(gen2Event.id, {
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
    });

    // Desbloqueia gen 2 e envia nova solicitação legítima
    await executeUnblockUser(coreSql, "user_alice", "user_private");
    await socialFollowUser({
      viewerId: "user_alice",
      targetUserId: "user_private",
      operationId: "op-after-unblock-req",
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
      profileSqlOverride: profileSql,
    });

    // Inserir evento atrasado da geração antiga (gen 1) manualmente na fila CORE e despachar:
    // DEVE detectar obsolescência (active=false, currentGeneration=2 > 1) e NÃO apagar a nova solicitação!
    const [staleRow] = await coreSql<{ id: string }>`
      INSERT INTO "core_social_outbox_events" (
        "eventType", "blockerId", "blockedId", "blockOperationId", "blockGeneration", "status"
      ) VALUES (
        'user_blocked', 'user_alice', 'user_private', 'blk-stale-gen-1', 1, 'pending'
      )
      RETURNING "id"
    `;
    const staleRes = await dispatchCoreBlockOutboxEventById(staleRow.id, {
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
    });
    assert.equal(staleRes.skippedObsolete, true);
    assert.equal((await socialSql`SELECT * FROM "user_follow_request"`).length, 1);

    // Agora re-bloqueia (gen 3): gen 3 deve limpar a nova solicitação com blockGeneration = 3
    await executeBlockUser(
      coreSql,
      "user_alice",
      "user_private",
      socialSql,
      "op-gen3-block",
    );
    assert.equal((await socialSql`SELECT * FROM "user_follow_request"`).length, 0);

    const lastLedger = await socialSql<{ eventType: string; payload: { blockGeneration?: number } }>`
      SELECT "eventType", "payload"
      FROM "social_ledger_events"
      ORDER BY "id" DESC
      LIMIT 1
    `;
    assert.equal(lastLedger[0].eventType, "follow_request_cancelled");
    assert.equal(lastLedger[0].payload.blockGeneration, 3);

    // Simular divergência ativa no CORE (user_block sem limpeza processada) e validar autoRepair da reconciliação
    await executeUnblockUser(coreSql, "user_alice", "user_private");
    await recordCoreUnblockInCoreTx(coreSql, { blockerId: "user_alice", targetId: "user_private" });
    await socialFollowUser({
      viewerId: "user_alice",
      targetUserId: "user_private",
      operationId: "op-diverge-req",
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
      profileSqlOverride: profileSql,
    });
    await coreSql`
      INSERT INTO "user_block" ("blockerId", "blockedId") VALUES ('user_alice', 'user_private')
    `;
    const auditBeforeRepair = await reconcileCoreBlockOutbox({
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
      autoRepair: false,
    });
    assert.equal(auditBeforeRepair.inSync, false);
    assert.ok(auditBeforeRepair.activeBlocksMissingProcessedCleanup.length >= 1);

    const repaired = await reconcileCoreBlockOutbox({
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
      autoRepair: true,
    });
    assert.equal(repaired.inSync, true);
    assert.equal((await socialSql`SELECT * FROM "user_follow_request"`).length, 0);

    const finalIntegrity = await verifyGlobalLedgerIntegrity(socialSql);
    assert.equal(finalIntegrity.valid, true);
  });
});

test("Etapa 2E — Concorrência CORE × SOCIAL, fences monotônicas, lease tokens, reconciliação segura e toggle HTTP transacional", async (t) => {
  const allowGate = async () => ({
    status: "allow" as const,
    trustStatus: "trusted" as const,
    shouldRenewTrust: false,
    redisAvailable: false,
  });

  const makeHttpFollowRequest = (params: {
    body: unknown;
    idempotencyKey?: string;
  }) => {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (params.idempotencyKey !== undefined) {
      headers["Idempotency-Key"] = params.idempotencyKey;
    }
    return new Request("https://hikari.local/api/profile/follow", {
      method: "POST",
      headers,
      body: JSON.stringify(params.body),
    });
  };

  await t.test("1. block -> unblock -> follow (nova solicitação) -> worker atrasado do block anterior NÃO remove nova solicitação", async () => {
    const { coreSql, socialSql, profileSql } = await setupDatabases();

    // Bloqueio gen 1 no CORE SEM despachar ainda (simulando worker lento/atrasado)
    const { event: gen1Outbox } = await recordCoreBlockWithOutboxInCoreTx(coreSql, {
      blockerId: "user_alice",
      targetId: "user_private",
      operationId: "op-2e-block-1",
    });
    assert.equal(Number(gen1Outbox.blockGeneration), 1);

    // Desbloqueia propagando fence para SOCIAL
    await executeUnblockUser(coreSql, "user_alice", "user_private", socialSql);

    const fenceAfterUnblock = await socialSql<{
      lastProcessedGeneration: string | number;
      active: boolean;
    }>`
      SELECT "lastProcessedGeneration", "active"
      FROM "social_block_fences"
      WHERE "blockerId" = 'user_alice' AND "blockedId" = 'user_private'
    `;
    assert.equal(Number(fenceAfterUnblock[0].lastProcessedGeneration), 1);
    assert.equal(fenceAfterUnblock[0].active, false);

    // Nova solicitação criada após desbloqueio
    const followRes = await socialFollowUser({
      viewerId: "user_alice",
      targetUserId: "user_private",
      operationId: "op-2e-req-after-unblock",
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
      profileSqlOverride: profileSql,
    });
    assert.equal(followRes.status, "requested");
    assert.equal(followRes.hasPendingRequest, true);

    // Worker atrasado do bloqueio gen 1 tenta executar agora
    const lateDispatch = await dispatchCoreBlockOutboxEventById(gen1Outbox.id, {
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
    });
    assert.equal(lateDispatch.skippedObsolete, true);
    assert.equal(lateDispatch.status, "processed");

    // Solicitação criada após desbloqueio deve permanecer intacta!
    const reqs = await socialSql`
      SELECT * FROM "user_follow_request"
      WHERE "requesterId" = 'user_alice' AND "targetId" = 'user_private' AND "status" = 'pending'
    `;
    assert.equal(reqs.length, 1);

    // Mesmo sem socialSqlOverride no unblock (fallback puro via revalidação CORE), gen anterior não pode apagar nova solicitação
    const { coreSql: core2, socialSql: social2, profileSql: profile2 } = await setupDatabases();
    const { event: gen1NoOverride } = await recordCoreBlockWithOutboxInCoreTx(core2, {
      blockerId: "user_alice",
      targetId: "user_private",
      operationId: "op-2e-block-fallback-1",
    });
    await executeUnblockUser(core2, "user_alice", "user_private");
    await socialFollowUser({
      viewerId: "user_alice",
      targetUserId: "user_private",
      operationId: "op-2e-req-fallback-1",
      coreSqlOverride: core2,
      socialSqlOverride: social2,
      profileSqlOverride: profile2,
    });
    const lateFallback = await dispatchCoreBlockOutboxEventById(gen1NoOverride.id, {
      coreSqlOverride: core2,
      socialSqlOverride: social2,
    });
    assert.equal(lateFallback.skippedObsolete, true);
    assert.equal((await social2`SELECT * FROM "user_follow_request"`).length, 1);

    assert.equal((await verifyGlobalLedgerIntegrity(socialSql)).valid, true);
    assert.equal((await verifyGlobalLedgerIntegrity(social2)).valid, true);
  });

  await t.test("2. block -> unblock -> follow_request -> re-block -> worker atrasado de G1 é descartado pela fence e G2 limpa no ledger", async () => {
    const { coreSql, socialSql, profileSql } = await setupDatabases();

    const { event: g1Outbox } = await recordCoreBlockWithOutboxInCoreTx(coreSql, {
      blockerId: "user_alice",
      targetId: "user_private",
      operationId: "op-2e-g1",
    });
    await executeUnblockUser(coreSql, "user_alice", "user_private", socialSql);
    await socialFollowUser({
      viewerId: "user_alice",
      targetUserId: "user_private",
      operationId: "op-2e-req-mid",
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
      profileSqlOverride: profileSql,
    });

    // Tentativa tardia direta no SOCIAL com gen=1 (bypassando isCoreBlockOutboxEventStale) deve ser bloqueada pela social_block_fences
    const directStaleAttempt = await socialClearFollowRequestsOnBlock({
      blockerId: "user_alice",
      targetUserId: "user_private",
      operationId: "op-2e-stale-cleanup-g1",
      blockGeneration: 1,
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
    });
    assert.equal(directStaleAttempt.skippedStaleFence, true);
    assert.equal(directStaleAttempt.outgoingCancelled, false);
    assert.equal((await socialSql`SELECT * FROM "user_follow_request"`).length, 1);

    // Dispatcher para G1 também respeita e marca como processed(obsolete)
    const dispatchG1 = await dispatchCoreBlockOutboxEventById(g1Outbox.id, {
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
    });
    assert.equal(dispatchG1.skippedObsolete, true);
    assert.equal((await socialSql`SELECT * FROM "user_follow_request"`).length, 1);

    // Re-block gera G2 e efetivamente limpa a solicitação gravando blockGeneration = 2 no ledger
    await executeBlockUser(
      coreSql,
      "user_alice",
      "user_private",
      socialSql,
      "op-2e-g2",
    );
    assert.equal((await socialSql`SELECT * FROM "user_follow_request"`).length, 0);

    const fenceFinal = await socialSql<{
      lastProcessedGeneration: string | number;
      active: boolean;
    }>`
      SELECT "lastProcessedGeneration", "active"
      FROM "social_block_fences"
      WHERE "blockerId" = 'user_alice' AND "blockedId" = 'user_private'
    `;
    assert.equal(Number(fenceFinal[0].lastProcessedGeneration), 2);
    assert.equal(fenceFinal[0].active, true);

    const ledgerEvents = await socialSql<{
      eventType: string;
      payload: { blockGeneration?: number };
    }>`
      SELECT "eventType", "payload"
      FROM "social_ledger_events"
      ORDER BY "id" ASC
    `;
    assert.deepEqual(ledgerEvents, [
      { eventType: "follow_requested", payload: { targetAccountType: "private" } },
      { eventType: "follow_request_cancelled", payload: { reason: "block", blockGeneration: 2 } },
    ]);
    assert.equal((await verifyGlobalLedgerIntegrity(socialSql)).valid, true);
  });

  await t.test("3. Bloqueio concorrente durante socialFollowUser em andamento é bloqueado na revalidação CORE in-tx (403 + rollback)", async () => {
    const { coreSql, socialSql, profileSql } = await setupDatabases();

    let stageHits = 0;
    let blockCommittedDuringFollow = false;

    // Intercepta a query em `user` (actorRow) entre o pré-check inicial de block e a abertura da transação SOCIAL
    const interleavedCoreSql = (async <T = Record<string, unknown>>(
      strings: TemplateStringsArray,
      ...values: unknown[]
    ): Promise<T[]> => {
      const joined = strings.join(" ");
      const rows = await coreSql<T>(strings, ...values);
      if (
        !blockCommittedDuringFollow &&
        joined.includes('AS "otherId"') &&
        joined.includes('FROM "user_block"')
      ) {
        stageHits += 1;
        blockCommittedDuringFollow = true;
        await executeBlockUser(
          coreSql,
          "user_bob",
          "user_alice",
          socialSql,
          "op-2e-concurrent-block-follow",
        );
      }
      return rows;
    }) as unknown as Sql;
    interleavedCoreSql.query = coreSql.query.bind(coreSql);
    interleavedCoreSql.transaction = coreSql.transaction?.bind(coreSql);

    await assert.rejects(
      () =>
        socialFollowUser({
          viewerId: "user_alice",
          targetUserId: "user_bob",
          operationId: "op-2e-follow-vs-block",
          coreSqlOverride: interleavedCoreSql,
          socialSqlOverride: socialSql,
          profileSqlOverride: profileSql,
        }),
      (err: unknown) =>
        err instanceof SocialMutationError &&
        err.statusCode === 403 &&
        err.code === "BLOCKED_INTERACTION",
    );

    assert.equal(stageHits, 1);
    assert.equal((await socialSql`SELECT * FROM "user_follow"`).length, 0);
    assert.equal(
      (
        await socialSql`
          SELECT * FROM "social_operations"
          WHERE "actorId" = 'user_alice'
        `
      ).length,
      0,
    );
    assert.equal((await socialSql`SELECT * FROM "social_ledger_events"`).length, 0);
    assert.equal((await socialSql`SELECT * FROM "social_outbox_events"`).length, 0);
  });

  await t.test("4. Bloqueio concorrente durante socialAcceptFollowRequest em andamento é bloqueado na revalidação CORE in-tx (403 + rollback)", async () => {
    const { coreSql, socialSql, profileSql } = await setupDatabases();

    await socialFollowUser({
      viewerId: "user_alice",
      targetUserId: "user_private",
      operationId: "op-2e-req-before-accept-race",
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
      profileSqlOverride: profileSql,
    });

    let blockCommitted = false;
    const interleavedCoreSql = (async <T = Record<string, unknown>>(
      strings: TemplateStringsArray,
      ...values: unknown[]
    ): Promise<T[]> => {
      const joined = strings.join(" ");
      const rows = await coreSql<T>(strings, ...values);
      if (
        !blockCommitted &&
        joined.includes('SELECT "name"') &&
        joined.includes('FROM "user"')
      ) {
        blockCommitted = true;
        await recordCoreBlockWithOutboxInCoreTx(coreSql, {
          blockerId: "user_alice",
          targetId: "user_private",
          operationId: "op-2e-concurrent-block-accept",
        });
      }
      return rows;
    }) as unknown as Sql;
    interleavedCoreSql.query = coreSql.query.bind(coreSql);
    interleavedCoreSql.transaction = coreSql.transaction?.bind(coreSql);

    await assert.rejects(
      () =>
        socialAcceptFollowRequest({
          ownerId: "user_private",
          requesterId: "user_alice",
          operationId: "op-2e-accept-vs-block",
          coreSqlOverride: interleavedCoreSql,
          socialSqlOverride: socialSql,
          profileSqlOverride: profileSql,
        }),
      (err: unknown) =>
        err instanceof SocialMutationError &&
        err.statusCode === 403 &&
        err.code === "BLOCKED_INTERACTION",
    );

    assert.equal(blockCommitted, true);
    assert.equal((await socialSql`SELECT * FROM "user_follow"`).length, 0);
    // Apenas o evento inicial `follow_requested` existe no ledger; accept foi integralmente revertido
    assert.equal((await socialSql`SELECT * FROM "social_ledger_events"`).length, 1);
    assert.equal((await verifyGlobalLedgerIntegrity(socialSql)).valid, true);
  });

  await t.test("5. Lease token impede worker atrasado/expirado de sobrescrever status/socialResult/retry após retomada de outro worker", async () => {
    const { corePg, coreSql, socialSql, profileSql } = await setupDatabases();

    await socialFollowUser({
      viewerId: "user_alice",
      targetUserId: "user_private",
      operationId: "op-2e-lease-req",
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
      profileSqlOverride: profileSql,
    });

    const { event } = await recordCoreBlockWithOutboxInCoreTx(coreSql, {
      blockerId: "user_alice",
      targetId: "user_private",
      operationId: "op-2e-lease-blk",
    });

    // Barreira: Worker A faz o claim e antes de finalizar na CORE outbox, seu lock expira (>5min),
    // recover + Worker B assumem novo leaseToken e concluem o processamento.
    let workerATookOverByB = false;
    let releaseWorkerA!: () => void;
    const workerAReady = new Promise<void>((r) => {
      releaseWorkerA = r;
    });

    const slowWorkerACoreSql = (async <T = Record<string, unknown>>(
      strings: TemplateStringsArray,
      ...values: unknown[]
    ): Promise<T[]> => {
      const joined = strings.join(" ");
      // Ao finalizar como 'processed' ou backoff, simular suspensão pré-finalize até Worker B concluir
      if (
        !workerATookOverByB &&
        joined.includes('UPDATE "core_social_outbox_events"') &&
        joined.includes('"leaseToken" =') &&
        joined.includes('"status" = \'processed\'')
      ) {
        workerATookOverByB = true;
        // Simular expiração do lock do Worker A e tomada pelo Worker B via processCoreBlockOutboxBatch
        await corePg.query(
          `UPDATE "core_social_outbox_events" SET "lockedAt" = NOW() - INTERVAL '10 minutes' WHERE "id" = $1`,
          [event.id],
        );
        const recovered = await recoverStaleCoreBlockOutboxLocks(5, coreSql);
        assert.equal(recovered, 1);
        const batchB = await processCoreBlockOutboxBatch({
          coreSqlOverride: coreSql,
          socialSqlOverride: socialSql,
        });
        assert.equal(batchB.processed, 1);
        releaseWorkerA();
        await workerAReady;
      }
      return coreSql<T>(strings, ...values);
    }) as unknown as Sql;
    slowWorkerACoreSql.query = coreSql.query.bind(coreSql);
    slowWorkerACoreSql.transaction = coreSql.transaction?.bind(coreSql);

    // Worker A não deve sobrescrever nem falhar silenciosamente; com throwOnError=false reporta leaseLost: true
    const workerARes = await dispatchCoreBlockOutboxEventById(event.id, {
      coreSqlOverride: slowWorkerACoreSql,
      socialSqlOverride: socialSql,
    });
    assert.equal(workerATookOverByB, true);
    assert.equal(workerARes.leaseLost, true);
    assert.equal(workerARes.status, "processed");

    // Estado final no banco permanece exatamente como gravado pelo Worker B (processed, leaseToken NULL, attempts 0)
    const rowAfterSuccess = await coreSql<{
      status: string;
      attempts: number;
      leaseToken: string | null;
      lockedAt: string | null;
      socialResult: Record<string, unknown> | null;
    }>`
      SELECT "status", "attempts", "leaseToken"::text AS "leaseToken", "lockedAt", "socialResult"
      FROM "core_social_outbox_events"
      WHERE "id" = ${event.id}
    `;
    assert.equal(rowAfterSuccess[0].status, "processed");
    assert.equal(Number(rowAfterSuccess[0].attempts), 0);
    assert.equal(rowAfterSuccess[0].leaseToken, null);
    assert.equal(rowAfterSuccess[0].lockedAt, null);
    assert.equal(rowAfterSuccess[0].socialResult?.outgoingCancelled, true);

    // Agora testar proteção de lease também no caminho de erro (catch) com throwOnError: true -> CoreBlockOutboxLeaseLostError
    const { corePg: corePg2, coreSql: core2 } = await setupDatabases();
    await core2`INSERT INTO "user_block" ("blockerId", "blockedId") VALUES ('user_bob', 'user_private') ON CONFLICT DO NOTHING`;
    const { event: errEvent } = await recordCoreBlockWithOutboxInCoreTx(core2, {
      blockerId: "user_bob",
      targetId: "user_private",
      operationId: "op-2e-lease-err",
    });

    // Quebra temporária em SOCIAL causa erro durante execução do Worker A; antes do retry UPDATE, Worker B rouba a lease!
    let stolenBeforeBackoff = false;
    const failingWorkerACoreSql = (async <T = Record<string, unknown>>(
      strings: TemplateStringsArray,
      ...values: unknown[]
    ): Promise<T[]> => {
      const joined = strings.join(" ");
      if (
        !stolenBeforeBackoff &&
        joined.includes('UPDATE "core_social_outbox_events"') &&
        joined.includes('"attempts" =') &&
        joined.includes('"leaseToken" = NULL')
      ) {
        stolenBeforeBackoff = true;
        await corePg2.query(
          `UPDATE "core_social_outbox_events" SET "lockedAt" = NOW() - INTERVAL '10 minutes', "leaseToken" = gen_random_uuid() WHERE "id" = $1`,
          [errEvent.id],
        );
      }
      return core2<T>(strings, ...values);
    }) as unknown as Sql;
    failingWorkerACoreSql.query = core2.query.bind(core2);
    failingWorkerACoreSql.transaction = core2.transaction?.bind(core2);

    const brokenSocialSql = (async () => {
      throw new Error("simulated_transient_social_outage");
    }) as unknown as Sql;
    brokenSocialSql.query = brokenSocialSql as unknown as Sql["query"];
    brokenSocialSql.transaction = (async () => {
      throw new Error("simulated_transient_social_outage");
    }) as unknown as Sql["transaction"];

    await assert.rejects(
      () =>
        dispatchCoreBlockOutboxEventById(errEvent.id, {
          coreSqlOverride: failingWorkerACoreSql,
          socialSqlOverride: brokenSocialSql,
          throwOnError: true,
        }),
      (e: unknown) => e instanceof CoreBlockOutboxLeaseLostError,
    );
    assert.equal(stolenBeforeBackoff, true);
    // Worker A não zerou leaseToken nem reescreveu status='pending' do novo dono Worker B
    const afterSteal = await core2<{ status: string; attempts: number; leaseToken: string | null }>`
      SELECT "status", "attempts", "leaseToken"::text AS "leaseToken"
      FROM "core_social_outbox_events"
      WHERE "id" = ${errEvent.id}
    `;
    assert.equal(afterSteal[0].status, "processing");
    assert.equal(Number(afterSteal[0].attempts), 0);
    assert.ok(afterSteal[0].leaseToken !== null);
  });

  await t.test("6. Reconciliador Caso A: outbox ausente com user_block_generations.active = true preserva geração sem incrementar e sem alterar user_block", async () => {
    const { coreSql, socialSql, profileSql } = await setupDatabases();

    await socialFollowUser({
      viewerId: "user_alice",
      targetUserId: "user_private",
      operationId: "op-2e-rec-a-req",
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
      profileSqlOverride: profileSql,
    });

    const originalBlockCreatedAt = new Date("2024-01-01T00:00:00.000Z");
    await coreSql`
      INSERT INTO "user_block" ("blockerId", "blockedId", "createdAt")
      VALUES ('user_alice', 'user_private', ${originalBlockCreatedAt.toISOString()}::timestamptz)
    `;
    await coreSql`
      INSERT INTO "user_block_generations" ("blockerId", "blockedId", "generation", "active")
      VALUES ('user_alice', 'user_private', 5, true)
    `;

    const beforeAudit = await reconcileCoreBlockOutbox({
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
      autoRepair: false,
    });
    assert.equal(beforeAudit.inSync, false);
    assert.equal(beforeAudit.activeBlocksMissingProcessedCleanup.length, 1);
    assert.equal(beforeAudit.activeBlocksMissingProcessedCleanup[0].generation, 5);

    const repairRes = await reconcileCoreBlockOutbox({
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
      autoRepair: true,
    });
    assert.equal(repairRes.inSync, true);

    // Geração 5 preservada (zero incremento!) e createdAt de user_block intocado!
    const genAfter = await coreSql<{ generation: string | number; active: boolean }>`
      SELECT "generation", "active" FROM "user_block_generations"
      WHERE "blockerId" = 'user_alice' AND "blockedId" = 'user_private'
    `;
    assert.equal(Number(genAfter[0].generation), 5);
    assert.equal(genAfter[0].active, true);

    const blockAfter = await coreSql<{ createdAt: Date | string }>`
      SELECT "createdAt" FROM "user_block"
      WHERE "blockerId" = 'user_alice' AND "blockedId" = 'user_private'
    `;
    assert.equal(
      new Date(blockAfter[0].createdAt).toISOString(),
      originalBlockCreatedAt.toISOString(),
    );

    const outboxRows = await coreSql<{ blockGeneration: string | number; status: string }>`
      SELECT "blockGeneration", "status" FROM "core_social_outbox_events"
      WHERE "blockerId" = 'user_alice' AND "blockedId" = 'user_private'
    `;
    assert.equal(outboxRows.length, 1);
    assert.equal(Number(outboxRows[0].blockGeneration), 5);
    assert.equal(outboxRows[0].status, "processed");

    assert.equal((await socialSql`SELECT * FROM "user_follow_request"`).length, 0);
    assert.equal((await verifyGlobalLedgerIntegrity(socialSql)).valid, true);
  });

  await t.test("7. Reconciliador Caso B: solicitação residual com outbox já processada limpa no SOCIAL sem incrementar geração e sem evento falso na core_social_outbox_events", async () => {
    const { coreSql, socialSql, profileSql } = await setupDatabases();

    await executeBlockUser(
      coreSql,
      "user_alice",
      "user_private",
      socialSql,
      "op-2e-rec-b-init",
    );

    // Inserir solicitação pendente residual no SOCIAL simulando divergência prévia já fechada na outbox
    await socialSql`
      INSERT INTO "user_follow_request" ("requesterId", "targetId", "status")
      VALUES ('user_alice', 'user_private', 'pending')
    `;

    const audit = await reconcileCoreBlockOutbox({
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
      autoRepair: false,
    });
    assert.equal(audit.inSync, false);
    assert.equal(audit.lingeringSocialRequestsCount, 1);
    assert.equal(audit.activeBlocksMissingProcessedCleanup.length, 0);

    const repair = await reconcileCoreBlockOutbox({
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
      autoRepair: true,
    });
    assert.equal(repair.inSync, true);
    assert.equal(repair.lingeringSocialRequestsCount, 0);

    // Geração continua 1 e core_social_outbox_events continua com exatamente 1 evento (não fabricou outro user_blocked!)
    const genAfter = await coreSql<{ generation: string | number }>`
      SELECT "generation" FROM "user_block_generations"
      WHERE "blockerId" = 'user_alice' AND "blockedId" = 'user_private'
    `;
    assert.equal(Number(genAfter[0].generation), 1);
    assert.equal((await coreSql`SELECT * FROM "core_social_outbox_events"`).length, 1);

    const ledgerEvents = await socialSql<{
      eventType: string;
      payload: { reason?: string; blockGeneration?: number };
    }>`
      SELECT "eventType", "payload" FROM "social_ledger_events"
    `;
    assert.deepEqual(ledgerEvents, [
      {
        eventType: "follow_request_cancelled",
        payload: { reason: "block_reconciliation", blockGeneration: 1 },
      },
    ]);
    assert.equal((await verifyGlobalLedgerIntegrity(socialSql)).valid, true);
  });

  await t.test("8. socialFollowUser não retorna falso 'already following' após unfollow concorrente antes do lock", async () => {
    const { coreSql, socialSql, profileSql } = await setupDatabases();

    // Estado inicial: Alice já segue Bob
    await socialFollowUser({
      viewerId: "user_alice",
      targetUserId: "user_bob",
      operationId: "op-2e-precheck-seed",
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
      profileSqlOverride: profileSql,
    });

    // Barreira: socialFollowUser executa o pre-check não autoritativo (`socialIsFollowing` = true),
    // então antes do lock, um unfollow concorrente remove o vínculo; ao adquirir o lock,
    // `socialFollowUser` deve consultar `liveState.isFollowing === false` e efetuar o novo follow!
    let unfollowedBetweenCheckAndLock = false;
    const barrierSocialSql = (async <T = Record<string, unknown>>(
      strings: TemplateStringsArray,
      ...values: unknown[]
    ): Promise<T[]> => {
      const joined = strings.join(" ");
      const rows = await socialSql<T>(strings, ...values);
      if (
        !unfollowedBetweenCheckAndLock &&
        joined.includes('FROM "user_follow"') &&
        joined.includes('AS "exists"')
      ) {
        unfollowedBetweenCheckAndLock = true;
        await socialUnfollowUser({
          viewerId: "user_alice",
          targetUserId: "user_bob",
          operationId: "op-2e-concurrent-unfollow",
          coreSqlOverride: coreSql,
          socialSqlOverride: socialSql,
        });
      }
      return rows;
    }) as unknown as Sql;
    barrierSocialSql.query = socialSql.query.bind(socialSql);
    barrierSocialSql.transaction = socialSql.transaction?.bind(socialSql);

    const followRes = await socialFollowUser({
      viewerId: "user_alice",
      targetUserId: "user_bob",
      operationId: "op-2e-refollow-after-unfollow",
      coreSqlOverride: coreSql,
      socialSqlOverride: barrierSocialSql,
      profileSqlOverride: profileSql,
    });

    assert.equal(unfollowedBetweenCheckAndLock, true);
    assert.equal(followRes.status, "following");
    assert.equal(followRes.following, true);
    assert.equal(followRes.followersCount, 1);

    const follows = await socialSql`SELECT * FROM "user_follow"`;
    assert.equal(follows.length, 1);

    const aggEvents = await socialSql<{
      eventType: string;
      aggregateVersion: number;
    }>`
      SELECT "eventType", "aggregateVersion"
      FROM "social_ledger_events"
      ORDER BY "id" ASC
    `;
    assert.deepEqual(aggEvents, [
      { eventType: "follow_created", aggregateVersion: 1 },
      { eventType: "follow_removed", aggregateVersion: 2 },
      { eventType: "follow_created", aggregateVersion: 3 },
    ]);
    assert.equal((await verifyGlobalLedgerIntegrity(socialSql)).valid, true);
  });

  await t.test("9. Retry de toggle HTTP com mesmo Idempotency-Key após mudança de estado preserva replay sem inverter direção nem retornar 409", async () => {
    const { coreSql, socialSql, profileSql } = await setupDatabases();
    const resolveAlice = async () => ({ id: "user_alice" }) as any;
    const toggleOpKey = "op-2e-toggle-retry-1";

    const firstRes = await executeProfileFollowHttpRequest(
      makeHttpFollowRequest({
        body: { targetUserId: "user_bob" },
        idempotencyKey: toggleOpKey,
      }),
      {
        coreSqlOverride: coreSql,
        socialSqlOverride: socialSql,
        profileSqlOverride: profileSql,
        evaluateGate: allowGate,
        resolveUser: resolveAlice,
      },
    );
    assert.equal(firstRes.status, 200);
    assert.equal((await firstRes.json()).following, true);

    // Estado muda externamente (unfollow com outra chave)
    await socialUnfollowUser({
      viewerId: "user_alice",
      targetUserId: "user_bob",
      operationId: "op-2e-external-unfollow",
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
    });

    // Retry tardio em modo toggle com `toggleOpKey` deve fazer replay da operação original (`follow`) e NÃO iniciar unfollow
    const retryRes = await executeProfileFollowHttpRequest(
      makeHttpFollowRequest({
        body: { targetUserId: "user_bob" },
        idempotencyKey: toggleOpKey,
      }),
      {
        coreSqlOverride: coreSql,
        socialSqlOverride: socialSql,
        profileSqlOverride: profileSql,
        evaluateGate: allowGate,
        resolveUser: resolveAlice,
      },
    );
    assert.equal(retryRes.status, 200);
    const retryJson = await retryRes.json();
    assert.equal(retryJson.following, false);
    assert.equal(retryJson.status, "none");

    // Nenhuma terceira mutação no ledger
    assert.equal((await socialSql`SELECT * FROM "social_ledger_events"`).length, 2);
    assert.equal((await verifyGlobalLedgerIntegrity(socialSql)).valid, true);
  });

  await t.test("10. Reuso do mesmo Idempotency-Key no toggle HTTP para targetUserId distinto retorna 409 Conflict dentro da transação", async () => {
    const { coreSql, socialSql, profileSql } = await setupDatabases();
    const resolveAlice = async () => ({ id: "user_alice" }) as any;
    const sharedKey = "op-2e-cross-target-toggle";

    const okRes = await executeProfileFollowHttpRequest(
      makeHttpFollowRequest({
        body: { targetUserId: "user_bob" },
        idempotencyKey: sharedKey,
      }),
      {
        coreSqlOverride: coreSql,
        socialSqlOverride: socialSql,
        profileSqlOverride: profileSql,
        evaluateGate: allowGate,
        resolveUser: resolveAlice,
      },
    );
    assert.equal(okRes.status, 200);

    const conflictRes = await executeProfileFollowHttpRequest(
      makeHttpFollowRequest({
        body: { targetUserId: "user_private" },
        idempotencyKey: sharedKey,
      }),
      {
        coreSqlOverride: coreSql,
        socialSqlOverride: socialSql,
        profileSqlOverride: profileSql,
        evaluateGate: allowGate,
        resolveUser: resolveAlice,
      },
    );
    assert.equal(conflictRes.status, 409);
    assert.equal((await socialSql`SELECT * FROM "user_follow_request"`).length, 0);
    assert.equal((await socialSql`SELECT * FROM "social_ledger_events"`).length, 1);
  });

  await t.test("11. Toggle HTTP concorrente COM mesmo Idempotency-Key serializa e executa no máximo 1 mutação", async () => {
    const { coreSql, socialSql, profileSql } = await setupDatabases();
    const resolveAlice = async () => ({ id: "user_alice" }) as any;
    const opKey = "op-2e-http-concurrent-same-key";

    const [r1, r2] = await Promise.all([
      executeProfileFollowHttpRequest(
        makeHttpFollowRequest({
          body: { targetUserId: "user_bob" },
          idempotencyKey: opKey,
        }),
        {
          coreSqlOverride: coreSql,
          socialSqlOverride: socialSql,
          profileSqlOverride: profileSql,
        evaluateGate: allowGate,
          resolveUser: resolveAlice,
        },
      ),
      executeProfileFollowHttpRequest(
        makeHttpFollowRequest({
          body: { targetUserId: "user_bob" },
          idempotencyKey: opKey,
        }),
        {
          coreSqlOverride: coreSql,
          socialSqlOverride: socialSql,
          profileSqlOverride: profileSql,
        evaluateGate: allowGate,
          resolveUser: resolveAlice,
        },
      ),
    ]);

    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal((await r1.json()).following, true);
    assert.equal((await r2.json()).following, true);
    assert.equal((await socialSql`SELECT * FROM "user_follow"`).length, 1);
    assert.equal((await socialSql`SELECT * FROM "social_ledger_events"`).length, 1);
    assert.equal((await socialSql`SELECT * FROM "social_outbox_events"`).length, 1);
    assert.equal((await verifyGlobalLedgerIntegrity(socialSql)).valid, true);
  });

  await t.test("12. Toggle HTTP concorrente SEM Idempotency-Key serializa sob lock do agregado e alterna sem duplicidade", async () => {
    const { coreSql, socialSql, profileSql } = await setupDatabases();
    const resolveAlice = async () => ({ id: "user_alice" }) as any;

    const [r1, r2] = await Promise.all([
      executeProfileFollowHttpRequest(
        makeHttpFollowRequest({ body: { targetUserId: "user_bob" } }),
        {
          coreSqlOverride: coreSql,
          socialSqlOverride: socialSql,
          profileSqlOverride: profileSql,
        evaluateGate: allowGate,
          resolveUser: resolveAlice,
        },
      ),
      executeProfileFollowHttpRequest(
        makeHttpFollowRequest({ body: { targetUserId: "user_bob" } }),
        {
          coreSqlOverride: coreSql,
          socialSqlOverride: socialSql,
          profileSqlOverride: profileSql,
        evaluateGate: allowGate,
          resolveUser: resolveAlice,
        },
      ),
    ]);

    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    const j1 = await r1.json();
    const j2 = await r2.json();
    // Como um vê isFollowing=false (follow -> true) e o segundo entra após lock e vê isFollowing=true (unfollow -> false):
    assert.notEqual(j1.following, j2.following);
    assert.equal((await socialSql`SELECT * FROM "user_follow"`).length, 0);

    const events = await socialSql<{ eventType: string; aggregateVersion: number }>`
      SELECT "eventType", "aggregateVersion" FROM "social_ledger_events" ORDER BY "id" ASC
    `;
    assert.deepEqual(events, [
      { eventType: "follow_created", aggregateVersion: 1 },
      { eventType: "follow_removed", aggregateVersion: 2 },
    ]);
    assert.equal((await verifyGlobalLedgerIntegrity(socialSql)).valid, true);
  });

  await t.test("13. Reuso de Idempotency-Key de operação no-op no toggle HTTP retorna replay para mesmo alvo e 409 para alvo distinto", async () => {
    const { coreSql, socialSql, profileSql } = await setupDatabases();
    const resolveAlice = async () => ({ id: "user_alice" }) as any;

    // Seed: Alice já segue Bob
    await socialFollowUser({
      viewerId: "user_alice",
      targetUserId: "user_bob",
      operationId: "op-2e-seed-noop",
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
      profileSqlOverride: profileSql,
    });

    // Executa follow explícito redundante -> grava social_operations noOp: true
    const noopKey = "op-2e-noop-key-1";
    const noopRes = await executeProfileFollowHttpRequest(
      makeHttpFollowRequest({
        body: { targetUserId: "user_bob", action: "follow" },
        idempotencyKey: noopKey,
      }),
      {
        coreSqlOverride: coreSql,
        socialSqlOverride: socialSql,
        profileSqlOverride: profileSql,
        evaluateGate: allowGate,
        resolveUser: resolveAlice,
      },
    );
    assert.equal(noopRes.status, 200);

    // Retry em modo toggle (sem action) usando `noopKey` para o mesmo targetUserId -> replay 200 OK sem unfollow!
    const retryToggleRes = await executeProfileFollowHttpRequest(
      makeHttpFollowRequest({
        body: { targetUserId: "user_bob" },
        idempotencyKey: noopKey,
      }),
      {
        coreSqlOverride: coreSql,
        socialSqlOverride: socialSql,
        profileSqlOverride: profileSql,
        evaluateGate: allowGate,
        resolveUser: resolveAlice,
      },
    );
    assert.equal(retryToggleRes.status, 200);
    assert.equal((await retryToggleRes.json()).following, true);

    // Reuso de `noopKey` no toggle para alvo distinto (`user_private`) -> 409 Conflict!
    const conflictToggleRes = await executeProfileFollowHttpRequest(
      makeHttpFollowRequest({
        body: { targetUserId: "user_private" },
        idempotencyKey: noopKey,
      }),
      {
        coreSqlOverride: coreSql,
        socialSqlOverride: socialSql,
        profileSqlOverride: profileSql,
        evaluateGate: allowGate,
        resolveUser: resolveAlice,
      },
    );
    assert.equal(conflictToggleRes.status, 409);

    const opRows = await socialSql<{ resultSummary: Record<string, unknown> }>`
      SELECT "resultSummary"
      FROM "social_operations"
      WHERE "operationId" = ${deriveScopedLedgerOperationId("user_alice", noopKey)}
    `;
    assert.equal(opRows[0].resultSummary.noOp, true);
    assert.equal(opRows[0].resultSummary.targetUserId, "user_bob");
    assert.equal((await socialSql`SELECT * FROM "social_ledger_events"`).length, 1);
  });

  await t.test("14–15. Esquema carregado diretamente de migrations/0055_core_block_outbox.sql inclui coluna leaseToken e social_block_fences existe em 0003", async () => {
    const { coreSql, socialSql, profileSql } = await setupDatabases();

    const coreCols = await coreSql<{ column_name: string }>`
      SELECT column_name
      FROM information_schema.columns
      WHERE table_name = 'core_social_outbox_events'
    `;
    assert.ok(coreCols.some((c) => c.column_name === "leaseToken"));

    const socialTables = await socialSql<{ table_name: string }>`
      SELECT table_name
      FROM information_schema.tables
      WHERE table_name = 'social_block_fences'
    `;
    assert.equal(socialTables.length, 1);
  });

  await t.test("16. deriveCoreBlockOperationId usa composição binária length-prefixed sem colisão com delimitadores e rejeita entradas inválidas", () => {
    const blockerId = "user:a\0b";
    const clientOpId = "op:c\0d";
    const actual = deriveCoreBlockOperationId(blockerId, clientOpId);

    const blockerBytes = Buffer.from(blockerId, "utf8");
    const opBytes = Buffer.from(clientOpId, "utf8");
    const len1 = Buffer.allocUnsafe(2);
    len1.writeUInt16BE(blockerBytes.length, 0);
    const len2 = Buffer.allocUnsafe(2);
    len2.writeUInt16BE(opBytes.length, 0);
    const independentFrame = Buffer.concat([
      Buffer.from(CORE_BLOCK_OP_DOMAIN, "utf8"),
      Buffer.from([0x00]),
      len1,
      blockerBytes,
      len2,
      opBytes,
    ]);
    const expected = `blk2:${crypto.createHash("sha256").update(independentFrame).digest("hex")}`;
    assert.equal(actual, expected);

    // Fronteiras diferentes não colidem mesmo com caracteres '\0' e ':'
    assert.notEqual(
      deriveCoreBlockOperationId("a\0b", "c"),
      deriveCoreBlockOperationId("a", "b\0c"),
    );

    assert.throws(
      () => deriveCoreBlockOperationId("", "valid-op"),
      SocialOperationIdValidationError,
    );
    assert.throws(
      () => deriveCoreBlockOperationId(" user_padded ", "valid-op"),
      SocialOperationIdValidationError,
    );
    assert.throws(
      () => deriveCoreBlockOperationId("user_alice", " "),
      SocialOperationIdValidationError,
    );
    assert.throws(
      () => deriveCoreBlockOperationId("u".repeat(65), "valid-op"),
      SocialOperationIdValidationError,
    );
    assert.throws(
      () => deriveCoreBlockOperationId("user_alice", "k".repeat(129)),
      SocialOperationIdValidationError,
    );
  });

  await t.test("17. reconstructMissingCoreBlockOutboxInCoreTx mantém idempotência e integridade global quando outbox sumiu", async () => {
    const { coreSql, socialSql, profileSql } = await setupDatabases();

    await coreSql`INSERT INTO "user_block" ("blockerId", "blockedId") VALUES ('user_bob', 'user_alice')`;
    await coreSql`
      INSERT INTO "user_block_generations" ("blockerId", "blockedId", "generation", "active")
      VALUES ('user_bob', 'user_alice', 3, true)
    `;

    const ev1 = await reconstructMissingCoreBlockOutboxInCoreTx(coreSql, {
      blockerId: "user_bob",
      targetId: "user_alice",
    });
    const ev2 = await reconstructMissingCoreBlockOutboxInCoreTx(coreSql, {
      blockerId: "user_bob",
      targetId: "user_alice",
    });
    assert.ok(ev1 && ev2);
    assert.equal(ev1.id, ev2.id);
    assert.equal(ev1.blockGeneration, 3);
    assert.ok(ev1.blockOperationId.startsWith("blkrec1:"));

    await dispatchCoreBlockOutboxEventById(ev1.id, {
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
    });
    assert.equal((await verifyGlobalLedgerIntegrity(socialSql)).valid, true);
  });
});

test("Etapa 2G — Corrida Block × Follow (accept_request & follow_public), compensação causal, preservação e cron/reconciliador", async (t) => {
  function createPostCoreBlockCheckBarrierSql(
    coreSql: Sql,
    onPostCoreBlockCheck: () => Promise<void>,
  ): { wrappedSql: Sql; getHits: () => number } {
    let genQueries = 0;
    let triggered = false;
    const wrappedSql = (async <T = Record<string, unknown>>(
      strings: TemplateStringsArray,
      ...values: unknown[]
    ): Promise<T[]> => {
      const joined = strings.join(" ");
      const rows = await coreSql<T>(strings, ...values);
      if (joined.includes('FROM "user_block_generations"')) {
        genQueries += 1;
        // assertNoLiveCoreBlockAndSyncFenceInTx dispara 2 leituras paralelas (fwd + rev).
        // Acionar na 2ª garante que a janela pós-leitura do CORE e pré-commit no SOCIAL foi alcançada.
        if (genQueries === 2 && !triggered) {
          triggered = true;
          await onPostCoreBlockCheck();
        }
      }
      return rows;
    }) as unknown as Sql;
    wrappedSql.query = coreSql.query.bind(coreSql);
    wrappedSql.transaction = coreSql.transaction?.bind(coreSql);
    return { wrappedSql, getHits: () => (triggered ? 1 : 0) };
  }

  await t.test("Teste A — accept_request × block: follow criado na janela é compensado no ledger/outbox e não reaparece após unblock", async () => {
    const { coreSql, socialSql, profileSql } = await setupDatabases();

    // 1. Alice envia solicitação para user_private
    await socialFollowUser({
      viewerId: "user_alice",
      targetUserId: "user_private",
      operationId: "op-2g-a-req",
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
      profileSqlOverride: profileSql,
    });
    await processSocialOutboxBatch({
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
    });

    // Watermark pré-bloqueio antes de accept commitar (sem user_follow ativo)
    const preBlockSnapshot = await capturePreBlockFollowWatermark(
      socialSql,
      "user_alice",
      "user_private",
    );
    assert.equal(preBlockSnapshot.outgoing.exists, false);

    // 2. Barreira pós-revalidação CORE in-tx: block G=1 commita no CORE antes de accept commitar no SOCIAL
    let blockEventId = "";
    const barrier = createPostCoreBlockCheckBarrierSql(coreSql, async () => {
      const { event } = await recordCoreBlockWithOutboxInCoreTx(coreSql, {
        blockerId: "user_alice",
        targetId: "user_private",
        operationId: "op-2g-a-block",
        preExistingFollows: preBlockSnapshot,
      });
      blockEventId = event.id;
    });

    const acceptRes = await socialAcceptFollowRequest({
      ownerId: "user_private",
      requesterId: "user_alice",
      operationId: "op-2g-a-accept",
      coreSqlOverride: barrier.wrappedSql,
      socialSqlOverride: socialSql,
      profileSqlOverride: profileSql,
    });
    assert.equal(barrier.getHits(), 1);
    assert.equal(acceptRes.success, true);

    // Follow foi indevidamente materializado durante a janela
    assert.equal(
      (
        await socialSql`
          SELECT * FROM "user_follow"
          WHERE "followerId" = 'user_alice' AND "followingId" = 'user_private'
        `
      ).length,
      1,
    );

    // 3. Worker CORE -> SOCIAL e batch SOCIAL -> CORE executam compensação e saneamento de notificações
    const coreBatch = await processCoreBlockOutboxBatch({
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
    });
    assert.equal(coreBatch.processed, 1);

    const outboxEvent = await coreSql<{ socialResult: Record<string, unknown> }>`
      SELECT "socialResult" FROM "core_social_outbox_events" WHERE "id" = ${blockEventId}
    `;
    assert.equal(outboxEvent[0].socialResult?.compensatedOutgoingFollow, true);

    await processSocialOutboxBatch({
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
    });

    // Vínculo removido, ledger íntegro com follow_removed compensatório e notificações limpas
    assert.equal((await socialSql`SELECT * FROM "user_follow"`).length, 0);
    assert.equal((await coreSql`SELECT * FROM "notification"`).length, 0);

    const ledgerEvents = await socialSql<{
      eventType: string;
      payload: {
        source?: string;
        observedBlockGeneration?: number;
        blockGeneration?: number;
      };
    }>`
      SELECT "eventType", "payload"
      FROM "social_ledger_events"
      ORDER BY "id" ASC
    `;
    const compensationEvent = ledgerEvents.find(
      (e) => e.eventType === "follow_removed",
    );
    assert.ok(compensationEvent);
    assert.equal(compensationEvent.payload.source, "block_race_compensation");
    assert.equal(compensationEvent.payload.observedBlockGeneration, 0);
    assert.equal(compensationEvent.payload.blockGeneration, 1);

    assert.equal((await verifyGlobalLedgerIntegrity(socialSql)).valid, true);

    // 4. Após unblock, o relacionamento da corrida NÃO reaparece
    await executeUnblockUser(coreSql, "user_alice", "user_private", socialSql);
    assert.equal((await socialSql`SELECT * FROM "user_follow"`).length, 0);
  });

  await t.test("Teste B — follow_public × block: follow criado na janela é compensado, notificação limpa e não volta após unblock", async () => {
    const { coreSql, socialSql, profileSql } = await setupDatabases();

    const preBlockSnapshot = await capturePreBlockFollowWatermark(
      socialSql,
      "user_bob",
      "user_alice",
    );
    assert.equal(preBlockSnapshot.incoming.exists, false);

    const barrier = createPostCoreBlockCheckBarrierSql(coreSql, async () => {
      await recordCoreBlockWithOutboxInCoreTx(coreSql, {
        blockerId: "user_bob",
        targetId: "user_alice",
        operationId: "op-2g-b-block",
        preExistingFollows: preBlockSnapshot,
      });
    });

    const followRes = await socialFollowUser({
      viewerId: "user_alice",
      targetUserId: "user_bob",
      operationId: "op-2g-b-follow",
      coreSqlOverride: barrier.wrappedSql,
      socialSqlOverride: socialSql,
      profileSqlOverride: profileSql,
    });
    assert.equal(barrier.getHits(), 1);
    assert.equal(followRes.following, true);

    assert.equal((await socialSql`SELECT * FROM "user_follow"`).length, 1);

    const coreBatch = await processCoreBlockOutboxBatch({
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
    });
    assert.equal(coreBatch.processed, 1);

    await processSocialOutboxBatch({
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
    });

    assert.equal((await socialSql`SELECT * FROM "user_follow"`).length, 0);
    assert.equal((await coreSql`SELECT * FROM "notification"`).length, 0);

    const removedEvents = await socialSql<{
      eventType: string;
      payload: { source?: string; observedBlockGeneration?: number };
    }>`
      SELECT "eventType", "payload"
      FROM "social_ledger_events"
      WHERE "eventType" = 'follow_removed'
    `;
    assert.equal(removedEvents.length, 1);
    assert.equal(removedEvents[0].payload.source, "block_race_compensation");
    assert.equal(removedEvents[0].payload.observedBlockGeneration, 0);

    const unfollowOutbox = await socialSql<{ eventType: string; status: string }>`
      SELECT "eventType", "status"
      FROM "social_outbox_events"
      WHERE "eventType" = 'unfollow'
    `;
    assert.equal(unfollowOutbox.length, 1);
    assert.equal(unfollowOutbox[0].status, "processed");
    assert.equal((await verifyGlobalLedgerIntegrity(socialSql)).valid, true);

    await executeUnblockUser(coreSql, "user_bob", "user_alice", socialSql);
    assert.equal((await socialSql`SELECT * FROM "user_follow"`).length, 0);
  });

  await t.test("Teste C — Follow legítimo pré-existente (follow -> block -> reconciliador -> unblock) é preservado", async () => {
    const { coreSql, socialSql, profileSql } = await setupDatabases();

    // Follow público legítimo e follow privado aceito legitimamente antes de bloquear
    await executeFollowUser(coreSql, "user_alice", "user_bob", socialSql, undefined, profileSql);
    await executeFollowUser(coreSql, "user_alice", "user_private", socialSql, undefined, profileSql);
    await executeAcceptFollowRequest(coreSql, "user_private", "user_alice", socialSql, undefined, profileSql);

    await executeBlockUser(coreSql, "user_alice", "user_bob", socialSql, "op-2g-c-blk-1");
    await executeBlockUser(coreSql, "user_private", "user_alice", socialSql, "op-2g-c-blk-2");

    // Nem o bloqueio nem a reconciliação devem remover follows pré-existentes
    const rec = await reconcileCoreBlockOutbox({
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
      autoRepair: true,
    });
    assert.equal(rec.inSync, true);
    assert.equal(rec.lingeringRacedFollowsCount, 0);

    assert.equal((await socialSql`SELECT * FROM "user_follow"`).length, 2);
    assert.equal(
      (
        await socialSql`
          SELECT * FROM "social_ledger_events" WHERE "eventType" = 'follow_removed'
        `
      ).length,
      0,
    );

    await executeUnblockUser(coreSql, "user_alice", "user_bob", socialSql);
    await executeUnblockUser(coreSql, "user_private", "user_alice", socialSql);
    assert.equal((await socialSql`SELECT * FROM "user_follow"`).length, 2);
    assert.equal((await verifyGlobalLedgerIntegrity(socialSql)).valid, true);
  });

  await t.test("Teste D — block -> unblock -> novo follow -> worker atrasado e reconciliador preservam novo follow", async () => {
    const { coreSql, socialSql, profileSql } = await setupDatabases();

    const preSnap = await capturePreBlockFollowWatermark(
      socialSql,
      "user_alice",
      "user_bob",
    );
    const { event: g1Outbox } = await recordCoreBlockWithOutboxInCoreTx(coreSql, {
      blockerId: "user_alice",
      targetId: "user_bob",
      operationId: "op-2g-d-block-g1",
      preExistingFollows: preSnap,
    });
    assert.equal(Number(g1Outbox.blockGeneration), 1);

    await executeUnblockUser(coreSql, "user_alice", "user_bob", socialSql);

    // Novo follow criado após unblock captura observedBlockGenerations = 1 (>= 1)
    await socialFollowUser({
      viewerId: "user_alice",
      targetUserId: "user_bob",
      operationId: "op-2g-d-follow-post-unblock",
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
      profileSqlOverride: profileSql,
    });

    const lateDispatch = await dispatchCoreBlockOutboxEventById(g1Outbox.id, {
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
    });
    assert.equal(lateDispatch.skippedObsolete, true);

    const rec = await reconcileCoreBlockOutbox({
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
      autoRepair: true,
    });
    assert.equal(rec.inSync, true);

    assert.equal((await socialSql`SELECT * FROM "user_follow"`).length, 1);
    assert.equal(
      (
        await socialSql`
          SELECT * FROM "social_ledger_events" WHERE "eventType" = 'follow_removed'
        `
      ).length,
      0,
    );
    assert.equal((await verifyGlobalLedgerIntegrity(socialSql)).valid, true);
  });

  await t.test("Teste E — block -> unblock -> follow -> re-block preserva follow pré-G2 e compensa apenas corrida em G2", async () => {
    const { coreSql, socialSql, profileSql } = await setupDatabases();

    // Ciclo 1: block G1 -> unblock -> follow público legítimo (observedGen = 1)
    await executeBlockUser(coreSql, "user_alice", "user_bob", socialSql, "op-2g-e-g1");
    await executeUnblockUser(coreSql, "user_alice", "user_bob", socialSql);

    await socialFollowUser({
      viewerId: "user_alice",
      targetUserId: "user_bob",
      operationId: "op-2g-e-legit-after-g1",
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
      profileSqlOverride: profileSql,
    });

    // Re-block G2 sem corrida: preserva follow legítimo pós-G1
    await executeBlockUser(coreSql, "user_alice", "user_bob", socialSql, "op-2g-e-g2");
    assert.equal(
      (
        await socialSql`
          SELECT * FROM "user_follow"
          WHERE "followerId" = 'user_alice' AND "followingId" = 'user_bob'
        `
      ).length,
      1,
    );

    // Agora testar corrida específica durante re-block G3 na direção reversa (bob -> alice),
    // mantendo alice -> bob preservado!
    await executeUnblockUser(coreSql, "user_alice", "user_bob", socialSql);
    const preG3Snap = await capturePreBlockFollowWatermark(
      socialSql,
      "user_alice",
      "user_bob",
    );
    assert.equal(preG3Snap.outgoing.exists, true);
    assert.equal(preG3Snap.incoming.exists, false);

    const barrierG3 = createPostCoreBlockCheckBarrierSql(coreSql, async () => {
      await recordCoreBlockWithOutboxInCoreTx(coreSql, {
        blockerId: "user_alice",
        targetId: "user_bob",
        operationId: "op-2g-e-g3-race",
        preExistingFollows: preG3Snap,
      });
    });

    // Bob tenta seguir Alice em corrida contra re-block G3 de Alice
    await socialFollowUser({
      viewerId: "user_bob",
      targetUserId: "user_alice",
      operationId: "op-2g-e-bob-raced-follow",
      coreSqlOverride: barrierG3.wrappedSql,
      socialSqlOverride: socialSql,
      profileSqlOverride: profileSql,
    });
    assert.equal(barrierG3.getHits(), 1);

    await processCoreBlockOutboxBatch({
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
    });

    // alice -> bob (legítimo pré-G2/G3) PRESERVADO; bob -> alice (corrida contra G3) COMPENSADO!
    const remainingFollows = await socialSql<{
      followerId: string;
      followingId: string;
    }>`
      SELECT "followerId", "followingId" FROM "user_follow"
    `;
    assert.deepEqual(remainingFollows, [
      { followerId: "user_alice", followingId: "user_bob" },
    ]);

    await executeUnblockUser(coreSql, "user_alice", "user_bob", socialSql);
    const afterUnblock = await socialSql<{
      followerId: string;
      followingId: string;
    }>`
      SELECT "followerId", "followingId" FROM "user_follow"
    `;
    assert.deepEqual(afterUnblock, [
      { followerId: "user_alice", followingId: "user_bob" },
    ]);
    assert.equal((await verifyGlobalLedgerIntegrity(socialSql)).valid, true);
  });

  await t.test("Teste F — Idempotência de compensação e replay não emitem segundo follow_removed nem avançam versão", async () => {
    const { coreSql, socialSql, profileSql } = await setupDatabases();

    const preSnap = await capturePreBlockFollowWatermark(
      socialSql,
      "user_alice",
      "user_bob",
    );
    const barrier = createPostCoreBlockCheckBarrierSql(coreSql, async () => {
      await recordCoreBlockWithOutboxInCoreTx(coreSql, {
        blockerId: "user_alice",
        targetId: "user_bob",
        operationId: "op-2g-f-block",
        preExistingFollows: preSnap,
      });
    });
    await socialFollowUser({
      viewerId: "user_alice",
      targetUserId: "user_bob",
      operationId: "op-2g-f-follow",
      coreSqlOverride: barrier.wrappedSql,
      socialSqlOverride: socialSql,
      profileSqlOverride: profileSql,
    });

    // Primeira execução com operationId explícito compensa
    const res1 = await socialClearFollowRequestsOnBlock({
      blockerId: "user_alice",
      targetUserId: "user_bob",
      operationId: "op-2g-f-comp-idemp",
      blockGeneration: 1,
      preExistingFollows: preSnap,
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
    });
    assert.equal(res1.compensatedOutgoingFollow, true);

    // Replay exato com mesmo operationId
    const resReplay = await socialClearFollowRequestsOnBlock({
      blockerId: "user_alice",
      targetUserId: "user_bob",
      operationId: "op-2g-f-comp-idemp",
      blockGeneration: 1,
      preExistingFollows: preSnap,
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
    });
    assert.equal(resReplay.replayed, true);

    // Nova execução via reconciliador (operationId distinto) após compensação já concluída -> no-op
    const rec1 = await reconcileCoreBlockOutbox({
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
      autoRepair: true,
    });
    const rec2 = await reconcileCoreBlockOutbox({
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
      autoRepair: true,
    });
    assert.equal(rec1.inSync, true);
    assert.equal(rec2.inSync, true);

    const ledgerRows = await socialSql<{
      eventType: string;
      aggregateVersion: number;
    }>`
      SELECT "eventType", "aggregateVersion"
      FROM "social_ledger_events"
      ORDER BY "id" ASC
    `;
    assert.deepEqual(ledgerRows, [
      { eventType: "follow_created", aggregateVersion: 1 },
      { eventType: "follow_removed", aggregateVersion: 2 },
    ]);
    assert.equal((await verifyGlobalLedgerIntegrity(socialSql)).valid, true);
  });

  await t.test("Teste G — Unfollow concorrente antes da compensação evita evento duplicado e mantém aggregateVersion consistente", async () => {
    const { coreSql, socialSql, profileSql } = await setupDatabases();

    const preSnap = await capturePreBlockFollowWatermark(
      socialSql,
      "user_alice",
      "user_bob",
    );
    const barrier = createPostCoreBlockCheckBarrierSql(coreSql, async () => {
      await recordCoreBlockWithOutboxInCoreTx(coreSql, {
        blockerId: "user_alice",
        targetId: "user_bob",
        operationId: "op-2g-g-block",
        preExistingFollows: preSnap,
      });
    });

    await socialFollowUser({
      viewerId: "user_alice",
      targetUserId: "user_bob",
      operationId: "op-2g-g-follow",
      coreSqlOverride: barrier.wrappedSql,
      socialSqlOverride: socialSql,
      profileSqlOverride: profileSql,
    });

    // Unfollow legítimo chega antes da compensação adquirir o lock
    const unfollowRes = await socialUnfollowUser({
      viewerId: "user_alice",
      targetUserId: "user_bob",
      operationId: "op-2g-g-unfollow-first",
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
    });
    assert.equal(unfollowRes.following, false);

    // Worker de compensação e reconciliador rodam em seguida -> zero follow_removed extra!
    const coreBatch = await processCoreBlockOutboxBatch({
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
    });
    assert.equal(coreBatch.processed, 1);

    const rec = await reconcileCoreBlockOutbox({
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
      autoRepair: true,
    });
    assert.equal(rec.inSync, true);

    const events = await socialSql<{
      eventType: string;
      aggregateVersion: number;
      payload: { source?: string };
    }>`
      SELECT "eventType", "aggregateVersion", "payload"
      FROM "social_ledger_events"
      ORDER BY "id" ASC
    `;
    assert.deepEqual(events, [
      {
        eventType: "follow_created",
        aggregateVersion: 1,
        payload: {
          targetAccountType: "public",
          observedBlockGenerations: { followerToTarget: 0, targetToFollower: 0 },
        },
      },
      {
        eventType: "follow_removed",
        aggregateVersion: 2,
        payload: { source: "unfollow" },
      },
    ]);
    assert.equal((await verifyGlobalLedgerIntegrity(socialSql)).valid, true);
  });

  await t.test("Teste H — cron.social-outbox e reconcileCoreBlockOutbox: auth, paginação, concorrência, falha sanitizada e Caso B", async () => {
    const { corePg, coreSql, socialSql, profileSql } = await setupDatabases();

    // Seed usuários adicionais para validar paginação limitada > 3
    for (const idx of [1, 2, 3, 4]) {
      const uid = `user_extra_${idx}`;
      await coreSql`
        INSERT INTO "user" ("id", "name") VALUES (${uid}, ${`Extra ${idx}`})
      `;
    }

    // 1. Fail-closed em produção com CRON_SECRET
    const prevSecret = process.env.CRON_SECRET;
    const prevVercelEnv = process.env.VERCEL_ENV;
    process.env.CRON_SECRET = "cron-secret-etapa-2g";
    process.env.VERCEL_ENV = "production";
    try {
      const unauthRes = await handleSocialOutboxCron(
        new Request("https://hikari.local/api/cron/social-outbox"),
        { coreSqlOverride: coreSql, socialSqlOverride: socialSql },
      );
      assert.equal(unauthRes.status, 401);

      const wrongRes = await handleSocialOutboxCron(
        new Request("https://hikari.local/api/cron/social-outbox", {
          headers: { Authorization: "Bearer wrong" },
        }),
        { coreSqlOverride: coreSql, socialSqlOverride: socialSql },
      );
      assert.equal(wrongRes.status, 401);

      // 2. Caso B via cron: divergência de corrida com outbox já fechada ou pendente + múltiplas contas paginadas
      const preSnap = await capturePreBlockFollowWatermark(
        socialSql,
        "user_alice",
        "user_bob",
      );
      const barrier = createPostCoreBlockCheckBarrierSql(coreSql, async () => {
        await recordCoreBlockWithOutboxInCoreTx(coreSql, {
          blockerId: "user_alice",
          targetId: "user_bob",
          operationId: "op-2g-h-blk-raced",
          preExistingFollows: preSnap,
        });
      });
      await socialFollowUser({
        viewerId: "user_alice",
        targetUserId: "user_bob",
        operationId: "op-2g-h-raced-follow",
        coreSqlOverride: barrier.wrappedSql,
        socialSqlOverride: socialSql,
        profileSqlOverride: profileSql,
      });

      // Criar mais 3 bloqueios adicionais (total = 4 bloqueios ativos) e marcar outbox do raced como
      // processed artificialmente para exercitar Caso B direto no reconcileCoreBlockOutbox!
      await corePg.query(`
        UPDATE "core_social_outbox_events"
        SET "status" = 'processed', "processedAt" = NOW()
        WHERE "blockerId" = 'user_alice' AND "blockedId" = 'user_bob'
      `);

      for (const uid of ["user_extra_1", "user_extra_2", "user_extra_3"]) {
        await executeBlockUser(coreSql, "user_alice", uid, socialSql);
      }

      // Audit com blockScanLimit = 2 vê no máximo 2 bloqueios mais recentes; offset = 2 alcança o restante
      const cronPage1 = await handleSocialOutboxCron(
        new Request(
          "https://hikari.local/api/cron/social-outbox?blockScanLimit=2&blockScanOffset=0&outboxBatchLimit=10",
          { headers: { Authorization: "Bearer cron-secret-etapa-2g" } },
        ),
        { coreSqlOverride: coreSql, socialSqlOverride: socialSql },
      );
      assert.equal(cronPage1.status, 200);
      const page1Json = await cronPage1.json();
      assert.equal(page1Json.success, true);
      assert.equal(page1Json.limits.blockScanLimit, 2);
      assert.equal(page1Json.limits.outboxBatchLimit, 10);

      const cronPage2 = await handleSocialOutboxCron(
        new Request(
          "https://hikari.local/api/cron/social-outbox?blockScanLimit=2&blockScanOffset=2&outboxBatchLimit=10",
          { headers: { "x-cron-secret": "cron-secret-etapa-2g" } },
        ),
        { coreSqlOverride: coreSql, socialSqlOverride: socialSql },
      );
      assert.equal(cronPage2.status, 200);
      const page2Json = await cronPage2.json();
      assert.equal(page2Json.success, true);
      assert.equal(page2Json.reconciliation.inSync, true);
      assert.equal(page2Json.reconciliation.lingeringRacedFollowsCount, 0);

      // user_alice -> user_bob foi compensado no Caso B SEM incrementar user_block_generations.generation!
      assert.equal(
        (
          await socialSql`
            SELECT * FROM "user_follow"
            WHERE "followerId" = 'user_alice' AND "followingId" = 'user_bob'
          `
        ).length,
        0,
      );
      const genAfterCaseB = await coreSql<{ generation: string | number }>`
        SELECT "generation" FROM "user_block_generations"
        WHERE "blockerId" = 'user_alice' AND "blockedId" = 'user_bob'
      `;
      assert.equal(Number(genAfterCaseB[0].generation), 1);

      // 3. Guarda contra execuções concorrentes sobrepostas do cron
      let holdStarted!: () => void;
      const holdPromise = new Promise<void>((r) => {
        holdStarted = r;
      });
      let releaseHold!: () => void;
      const releasePromise = new Promise<void>((r) => {
        releaseHold = r;
      });

      const firstRunPromise = handleSocialOutboxCron(
        new Request("https://hikari.local/api/cron/social-outbox", {
          headers: { Authorization: "Bearer cron-secret-etapa-2g" },
        }),
        {
          coreSqlOverride: coreSql,
          socialSqlOverride: socialSql,
          reconcileCoreBlockOutboxFn: async (opts) => {
            holdStarted();
            await releasePromise;
            return reconcileCoreBlockOutbox(opts);
          },
        },
      );

      await holdPromise;
      const overlappingRes = await handleSocialOutboxCron(
        new Request("https://hikari.local/api/cron/social-outbox", {
          headers: { Authorization: "Bearer cron-secret-etapa-2g" },
        }),
        { coreSqlOverride: coreSql, socialSqlOverride: socialSql },
      );
      releaseHold();

      const firstRes = await firstRunPromise;
      assert.equal(firstRes.status, 200);
      assert.equal(overlappingRes.status, 200);
      const overlapJson = await overlappingRes.json();
      assert.equal(overlapJson.skippedConcurrentRun, true);

      // 4. Isolamento e sanitização de falha sem vazamento de credenciais/PII
      const isolatedErrRes = await handleSocialOutboxCron(
        new Request("https://hikari.local/api/cron/social-outbox", {
          headers: { Authorization: "Bearer cron-secret-etapa-2g" },
        }),
        {
          coreSqlOverride: coreSql,
          socialSqlOverride: socialSql,
          reconcileCoreBlockOutboxFn: async () => {
            throw new Error(
              "pg failed at postgresql://admin:top_secret_pw@db.internal/hikari?sslmode=require",
            );
          },
        },
      );
      assert.equal(isolatedErrRes.status, 200);
      const isolatedJson = await isolatedErrRes.json();
      assert.equal(isolatedJson.success, true);
      assert.ok(isolatedJson.reconciliationError.includes("***"));
      assert.equal(isolatedJson.reconciliationError.includes("top_secret_pw"), false);

      const brokenCoreSql = (async () => {
        throw new Error(
          "fatal postgresql://user_x:never_leak_secret@neon.tech/db",
        );
      }) as unknown as Sql;
      brokenCoreSql.query = brokenCoreSql as unknown as Sql["query"];
      const fatalErrRes = await handleSocialOutboxCron(
        new Request("https://hikari.local/api/cron/social-outbox", {
          headers: { Authorization: "Bearer cron-secret-etapa-2g" },
        }),
        { coreSqlOverride: brokenCoreSql, socialSqlOverride: socialSql },
      );
      assert.equal(fatalErrRes.status, 500);
      const fatalJson = await fatalErrRes.json();
      assert.equal(fatalJson.success, false);
      assert.ok(fatalJson.detail.includes("***"));
      assert.equal(fatalJson.detail.includes("never_leak_secret"), false);
      assert.equal((await verifyGlobalLedgerIntegrity(socialSql)).valid, true);
    } finally {
      if (prevSecret === undefined) delete process.env.CRON_SECRET;
      else process.env.CRON_SECRET = prevSecret;
      if (prevVercelEnv === undefined) delete process.env.VERCEL_ENV;
      else process.env.VERCEL_ENV = prevVercelEnv;
    }
  });
});






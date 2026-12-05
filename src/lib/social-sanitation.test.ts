import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import type { Sql } from "@/lib/db";
import { withSocialTransaction } from "@/lib/social-db";
import {
  SocialOutboxConflictError,
  recordSocialOutboxEvent,
} from "@/lib/social-outbox";
import {
  buildSocialOperationDedupKey,
  socialFollowUser,
  socialUnfollowUser,
  socialCancelFollowRequest,
  socialAcceptFollowRequest,
  socialRejectFollowRequest,
  socialRemoveFollower,
  socialClearFollowRequestsOnBlock,
} from "@/lib/social-mutations";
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
  await socialPg.exec(migration1);
  await socialPg.exec(migration2);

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
    coreSql: wrapPGlite(corePg, corePg),
    socialSql: wrapPGlite(socialPg, socialPg),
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
    const { socialPg, coreSql, socialSql } = await setupDatabases();
    await enableOutboxFailure(socialPg);

    await assert.rejects(
      () =>
        socialFollowUser({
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
    assert.equal(follows.length, 0);
    assert.equal(outbox.length, 0);
  });

  await t.test("2. socialFollowUser (privado) reverte user_follow_request se outbox falhar", async () => {
    const { socialPg, coreSql, socialSql } = await setupDatabases();
    await enableOutboxFailure(socialPg);

    await assert.rejects(
      () =>
        socialFollowUser({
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
    assert.equal(requests.length, 0);
    assert.equal(outbox.length, 0);
  });

  await t.test("3. socialUnfollowUser reverte DELETE em user_follow se outbox falhar", async () => {
    const { socialPg, coreSql, socialSql } = await setupDatabases();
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
    const { socialPg, coreSql, socialSql } = await setupDatabases();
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
    const { socialPg, coreSql, socialSql } = await setupDatabases();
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
    const { socialPg, coreSql, socialSql } = await setupDatabases();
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
    const { socialPg, coreSql, socialSql } = await setupDatabases();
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
    const { coreSql, socialSql } = await setupDatabases();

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
    const { coreSql, socialSql } = await setupDatabases();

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
    const { socialPg, coreSql, socialSql } = await setupDatabases();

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
  const { coreSql, nonTxSocialSql, socialSql } = await setupDatabases();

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
  const { coreSql, socialSql } = await setupDatabases();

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
    const { coreSql, socialSql } = await setupDatabases();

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
      }),
      socialFollowUser({
        viewerId: "user_alice",
        targetUserId: "user_bob",
        coreSqlOverride: coreSql,
        socialSqlOverride: barrierSocialSql,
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
    const { coreSql, socialSql } = await setupDatabases();

    await Promise.all([
      socialFollowUser({
        viewerId: "user_alice",
        targetUserId: "user_bob",
        coreSqlOverride: coreSql,
        socialSqlOverride: socialSql,
      }),
      socialFollowUser({
        viewerId: "user_alice",
        targetUserId: "user_bob",
        coreSqlOverride: coreSql,
        socialSqlOverride: socialSql,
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
    const { socialPg, coreSql, socialSql } = await setupDatabases();
    await enableOutboxFailure(socialPg);

    await assert.rejects(
      () =>
        socialFollowUser({
          viewerId: "user_alice",
          targetUserId: "user_bob",
          coreSqlOverride: coreSql,
          socialSqlOverride: socialSql,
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
    });
    assert.equal(retryRes.following, true);
    assert.equal((await socialSql`SELECT * FROM "user_follow"`).length, 1);
    assert.equal((await socialSql`SELECT * FROM "social_outbox_events"`).length, 1);
  });
});

test("Etapa 1.1 — Deduplicação por operationId preserva ciclos legítimos e evita sobrescrita/conflito silencioso", async (t) => {
  await t.test("1. Ciclo público follow -> unfollow -> follow com operationIds distintos não é bloqueado", async () => {
    const { coreSql, socialSql } = await setupDatabases();

    await socialFollowUser({
      viewerId: "user_alice",
      targetUserId: "user_bob",
      operationId: "pub-follow-1",
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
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
    const { coreSql, socialSql } = await setupDatabases();

    await socialFollowUser({
      viewerId: "user_alice",
      targetUserId: "user_private",
      operationId: "priv-req-1",
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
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
    const { coreSql, socialSql } = await setupDatabases();

    await socialFollowUser({
      viewerId: "user_alice",
      targetUserId: "user_private",
      operationId: "cycle-1-req",
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
    });
    await socialAcceptFollowRequest({
      ownerId: "user_private",
      requesterId: "user_alice",
      operationId: "cycle-1-accept",
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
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
    const { coreSql, socialSql } = await setupDatabases();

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
    const { coreSql, socialSql } = await setupDatabases();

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
    await executeFollowUser(coreSql, "user_alice", "user_bob", socialSql, opFollow);
    assert.equal((await socialSql`SELECT * FROM "user_follow"`).length, 0);

    // 4. Novo follow legítimo + delayed retry do opUnfollow antigo não apaga o novo follow
    const opFollow2 = createSocialOperationId();
    await executeFollowUser(coreSql, "user_alice", "user_bob", socialSql, opFollow2);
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
    await executeFollowUser(coreSql, "user_alice", "user_private", socialSql, opPrivReq1);
    await executeFollowUser(coreSql, "user_alice", "user_private", socialSql, opPrivReq1);

    const opAccept1 = "priv-accept-retry-01";
    const acc1 = await executeAcceptFollowRequest(
      coreSql,
      "user_private",
      "user_alice",
      socialSql,
      opAccept1,
    );
    const acc2 = await executeAcceptFollowRequest(
      coreSql,
      "user_private",
      "user_alice",
      socialSql,
      opAccept1,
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
    await executeFollowUser(coreSql, "user_alice", "user_private", socialSql, opPrivReq2);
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
    await executeFollowUser(coreSql, "user_alice", "user_private", socialSql, opPrivReq3);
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
    await executeFollowUser(coreSql, "user_alice", "user_private", socialSql, opPrivReq4);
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
    const { coreSql, socialSql } = await setupDatabases();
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
    await executeFollowUser(coreSql, "user_alice", "user_private", socialSql, "req-before-block-1");
    await executeBlockUser(coreSql, "user_alice", "user_private", socialSql, "block-cycle-op-01");
    await executeUnblockUser(coreSql, "user_alice", "user_private");
    await executeFollowUser(coreSql, "user_alice", "user_private", socialSql, "req-before-block-2");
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
    const { coreSql, socialSql } = await setupDatabases();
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
    const { coreSql, socialSql } = await setupDatabases();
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
    const { coreSql, socialSql } = await setupDatabases();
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
    const { coreSql, socialSql } = await setupDatabases();
    const resolveAlice = async () => ({ id: "user_alice" }) as any;

    // HTTP sem Idempotency-Key
    const legacyHttp = await executeProfileFollowHttpRequest(
      makeHttpFollowRequest({ body: { targetUserId: "user_bob" } }),
      {
        coreSqlOverride: coreSql,
        socialSqlOverride: socialSql,
        evaluateGate: allowGate,
        resolveUser: resolveAlice,
      },
    );
    assert.equal(legacyHttp.status, 200);
    assert.equal((await legacyHttp.json()).following, true);

    // Chamadores execute* com 3 ou 4 argumentos legados (sem operationId)
    await executeUnfollowUser(coreSql, "user_alice", "user_bob", socialSql);
    await executeFollowUser(coreSql, "user_alice", "user_private", socialSql);
    await executeCancelFollowRequest(coreSql, "user_alice", "user_private", socialSql);
    await executeFollowUser(coreSql, "user_alice", "user_private", socialSql);
    await executeAcceptFollowRequest(coreSql, "user_private", "user_alice", socialSql);
    await executeRemoveFollower(coreSql, "user_private", "user_alice", socialSql);
    await executeFollowUser(coreSql, "user_alice", "user_private", socialSql);
    await executeRejectFollowRequest(coreSql, "user_private", "user_alice", socialSql);
    await executeFollowUser(coreSql, "user_alice", "user_private", socialSql);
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
    const { coreSql, socialSql } = await setupDatabases();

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



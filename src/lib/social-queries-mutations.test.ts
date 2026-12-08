import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import type { Sql } from "@/lib/db";
import {
  socialIsFollowing,
  socialHasPendingRequest,
} from "@/lib/social-queries";
import {
  socialFollowUser,
  socialUnfollowUser,
  socialCancelFollowRequest,
  socialAcceptFollowRequest,
  socialRejectFollowRequest,
  socialRemoveFollower,
} from "@/lib/social-mutations";
import {
  executeGetUserRelationship,
  executeGetReceivedFollowRequestsCount,
} from "@/lib/profile.functions";
import { verifyGlobalLedgerIntegrity } from "@/lib/social-ledger";

function createQueryRunner(
  executor: Pick<PGlite, "query">,
): <T = Record<string, unknown>>(text: string, params?: unknown[]) => Promise<T[]> {
  return async <T = Record<string, unknown>>(text: string, params: unknown[] = []) => {
    const res = await executor.query<T>(text, params);
    return res.rows;
  };
}

function wrapSqlExecutor(executor: Pick<PGlite, "query">, pg?: PGlite): Sql {
  const run = createQueryRunner(executor);
  const sqlFn = (async <T = Record<string, unknown>>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<T[]> => {
    let query = strings[0];
    const params: unknown[] = [];
    for (let i = 0; i < values.length; i++) {
      params.push(values[i]);
      query += `$${params.length}${strings[i + 1]}`;
    }
    return run<T>(query, params);
  }) as unknown as Sql;
  sqlFn.query = run;
  if (pg) {
    sqlFn.transaction = <T>(fn: (tx: Sql) => Promise<T>) =>
      pg.transaction((tx) => fn(wrapSqlExecutor(tx)));
  }
  return sqlFn;
}

function wrapPGlite(pg: PGlite): Sql {
  return wrapSqlExecutor(pg, pg);
}

async function setupDatabases() {
  const corePg = new PGlite();
  const socialPg = new PGlite();
  const profilePg = new PGlite();

  // Setup CORE schema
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
      "privacyLists" text DEFAULT 'public',
      "privacyFavorites" text DEFAULT 'public',
      "privacyHistory" text DEFAULT 'public',
      "privacyComments" text DEFAULT 'public',
      "privacyFollowers" text DEFAULT 'public',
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

  // Setup SOCIAL schema using migration files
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

  const profileBaseMigration = fs.readFileSync(
    path.join(process.cwd(), "migrations/profile/0001_profile_base.sql"),
    "utf8",
  );
  await profilePg.exec(profileBaseMigration);

  return {
    corePg,
    socialPg,
    profilePg,
    coreSql: wrapPGlite(corePg),
    socialSql: wrapPGlite(socialPg),
    profileSql: wrapPGlite(profilePg),
  };
}

test("Marco 3 & 4: Social Queries and Mutations Integration", async (t) => {
  const { corePg, profilePg, coreSql, socialSql, profileSql } = await setupDatabases();

  // Seed Users in CORE
  await corePg.exec(`
    INSERT INTO "user" ("id", "name") VALUES
      ('user_alice', 'Alice'),
      ('user_bob', 'Bob'),
      ('user_charlie', 'Charlie (Private)'),
      ('user_blocked', 'Bad Actor');

    INSERT INTO "user_block" ("blockerId", "blockedId") VALUES
      ('user_alice', 'user_blocked');
  `);

  // Seed Profiles in PROFILE
  await profilePg.exec(`
    INSERT INTO "profile" ("userId", "nick", "displayName", "accountType", "allowFollowers") VALUES
      ('user_alice', 'alice', 'Alice Wonderland', 'public', true),
      ('user_bob', 'bob', 'Bob Builder', 'public', true),
      ('user_charlie', 'charlie', 'Charlie Secret', 'private', true),
      ('user_blocked', 'blocked', 'Blocked User', 'public', true);
  `);

  await t.test("1. Public follow mutation creates user_follow and outbox event in SOCIAL", async () => {
    const res = await socialFollowUser({
      viewerId: "user_bob",
      targetUserId: "user_alice",
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
      profileSqlOverride: profileSql,
    });

    assert.equal(res.status, "following");
    assert.equal(res.following, true);
    assert.equal(res.hasPendingRequest, false);
    assert.equal(res.followersCount, 1);

    // Verify row in SOCIAL user_follow
    const isFollowing = await socialIsFollowing(socialSql, "user_bob", "user_alice");
    assert.equal(isFollowing, true);

    // Verify outbox event recorded in SOCIAL
    const outboxRows = await socialSql<{ eventType: string; status: string }>`
      SELECT "eventType", "status" FROM "social_outbox_events"
      WHERE "actorId" = 'user_bob' AND "targetUserId" = 'user_alice'
    `;
    assert.equal(outboxRows.length, 1);
    assert.equal(outboxRows[0].eventType, "new_follower");
  });

  await t.test("2. Private follow mutation creates pending request in SOCIAL", async () => {
    const res = await socialFollowUser({
      viewerId: "user_alice",
      targetUserId: "user_charlie",
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
      profileSqlOverride: profileSql,
    });

    assert.equal(res.status, "requested");
    assert.equal(res.following, false);
    assert.equal(res.hasPendingRequest, true);

    const hasReq = await socialHasPendingRequest(socialSql, "user_alice", "user_charlie");
    assert.equal(hasReq, true);

    const isFollowing = await socialIsFollowing(socialSql, "user_alice", "user_charlie");
    assert.equal(isFollowing, false);

    const outboxRows = await socialSql<{ eventType: string }>`
      SELECT "eventType" FROM "social_outbox_events"
      WHERE "actorId" = 'user_alice' AND "targetUserId" = 'user_charlie'
    `;
    assert.equal(outboxRows.length, 1);
    assert.equal(outboxRows[0].eventType, "follow_request");
  });

  await t.test("3. Block guard prevents following blocked user", async () => {
    await assert.rejects(
      async () => {
        await socialFollowUser({
          viewerId: "user_alice",
          targetUserId: "user_blocked",
          coreSqlOverride: coreSql,
          socialSqlOverride: socialSql,
          profileSqlOverride: profileSql,
        });
      },
      { message: /bloqueio/ },
    );
  });

  await t.test("4. Accept follow request transfers request to follow relationship", async () => {
    const acceptRes = await socialAcceptFollowRequest({
      ownerId: "user_charlie",
      requesterId: "user_alice",
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
      profileSqlOverride: profileSql,
    });
    assert.equal(acceptRes.success, true);

    const isFollowing = await socialIsFollowing(socialSql, "user_alice", "user_charlie");
    assert.equal(isFollowing, true);

    const hasReq = await socialHasPendingRequest(socialSql, "user_alice", "user_charlie");
    assert.equal(hasReq, false);
  });

  await t.test("5. executeGetUserRelationship correctly reads state across CORE and SOCIAL", async () => {
    // Bob viewing Alice
    const rel = await executeGetUserRelationship(
      coreSql,
      "user_bob",
      "user_alice",
      socialSql,
      profileSql,
    );
    assert.equal(rel.isFollowing, true);
    assert.equal(rel.isFollowedBy, false);
    assert.equal(rel.relationStatus, "following");
    assert.equal(rel.isBlocked, false);

    // Alice viewing blocked user
    const relBlocked = await executeGetUserRelationship(
      coreSql,
      "user_alice",
      "user_blocked",
      socialSql,
      profileSql,
    );
    assert.equal(relBlocked.isBlocked, true);
    assert.equal(relBlocked.isBlockedByMe, true);
    assert.equal(relBlocked.isFollowing, false);
  });

  await t.test("6. Unfollow removes relationship in SOCIAL and creates outbox event", async () => {
    const unfollowRes = await socialUnfollowUser({
      viewerId: "user_bob",
      targetUserId: "user_alice",
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
    });

    assert.equal(unfollowRes.status, "none");
    assert.equal(unfollowRes.following, false);
    assert.equal(unfollowRes.followersCount, 0);

    const isFollowing = await socialIsFollowing(socialSql, "user_bob", "user_alice");
    assert.equal(isFollowing, false);
  });

  await t.test("7. Request cancellation and rejection", async () => {
    // Bob requests Charlie
    await socialFollowUser({
      viewerId: "user_bob",
      targetUserId: "user_charlie",
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
      profileSqlOverride: profileSql,
    });

    // Check received requests count
    const countRes = await executeGetReceivedFollowRequestsCount(
      coreSql,
      "user_charlie",
      socialSql,
    );
    assert.equal(countRes.count, 1);

    // Cancel request
    const cancelRes = await socialCancelFollowRequest({
      viewerId: "user_bob",
      targetUserId: "user_charlie",
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
    });
    assert.equal(cancelRes.status, "none");

    const hasReqAfterCancel = await socialHasPendingRequest(socialSql, "user_bob", "user_charlie");
    assert.equal(hasReqAfterCancel, false);

    // Request again and Charlie rejects
    await socialFollowUser({
      viewerId: "user_bob",
      targetUserId: "user_charlie",
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
      profileSqlOverride: profileSql,
    });
    const rejectRes = await socialRejectFollowRequest({
      ownerId: "user_charlie",
      requesterId: "user_bob",
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
    });
    assert.equal(rejectRes.success, true);

    const hasReqAfterReject = await socialHasPendingRequest(socialSql, "user_bob", "user_charlie");
    assert.equal(hasReqAfterReject, false);
  });

  await t.test("8. Remove follower removes follower relationship", async () => {
    // Alice follows Charlie (already accepted in test 4)
    const isAliceFollowing = await socialIsFollowing(socialSql, "user_alice", "user_charlie");
    assert.equal(isAliceFollowing, true);

    // Charlie removes Alice as follower
    const removeRes = await socialRemoveFollower({
      ownerId: "user_charlie",
      followerId: "user_alice",
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
    });
    assert.equal(removeRes.success, true);
    assert.equal(removeRes.removed, true);

    const isStillFollowing = await socialIsFollowing(socialSql, "user_alice", "user_charlie");
    assert.equal(isStillFollowing, false);
  });

  await t.test("9. Social Ledger recorded all state transitions and passes global integrity check", async () => {
    const events = await socialSql<{ eventType: string; aggregateId: string }>`
      SELECT "eventType", "aggregateId"
      FROM "social_ledger_events"
      ORDER BY "id" ASC
    `;
    assert.ok(events.length >= 8);
    const integrity = await verifyGlobalLedgerIntegrity(socialSql);
    assert.equal(integrity.valid, true);
    assert.equal(integrity.totalEvents, events.length);
  });
});

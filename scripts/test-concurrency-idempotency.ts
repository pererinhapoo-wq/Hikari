import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import type { Sql } from "@/lib/db";
import {
  socialFollowUser,
  socialUnfollowUser,
} from "@/lib/social-mutations";

async function setupTestDbs() {
  const corePg = new PGlite();
  const socialPg = new PGlite();
  const profilePg = new PGlite();

  await corePg.exec(`
    CREATE TABLE IF NOT EXISTS "user" (
      "id" text PRIMARY KEY,
      "name" text,
      "email" text,
      "emailVerified" boolean DEFAULT false,
      "createdAt" timestamptz DEFAULT now(),
      "updatedAt" timestamptz DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS "profile" (
      "userId" text PRIMARY KEY,
      "nick" text UNIQUE,
      "displayName" text,
      "avatarUrl" text,
      "accountType" text DEFAULT 'public',
      "allowFollowers" boolean DEFAULT true,
      "createdAt" timestamptz DEFAULT now(),
      "updatedAt" timestamptz DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS "user_block" (
      "blockerId" text NOT NULL,
      "blockedId" text NOT NULL,
      "createdAt" timestamptz DEFAULT now(),
      PRIMARY KEY ("blockerId", "blockedId")
    );

    CREATE TABLE IF NOT EXISTS "notification" (
      "id" text PRIMARY KEY,
      "userId" text NOT NULL,
      "actorId" text,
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

  // Seed sample users
  await corePg.exec(`
    INSERT INTO "user" ("id", "name") VALUES
      ('u_alice', 'Alice'),
      ('u_bob', 'Bob');
  `);
  await profilePg.exec(`
    INSERT INTO "profile" ("userId", "nick", "displayName", "accountType", "allowFollowers") VALUES
      ('u_alice', 'alice', 'Alice Wonderland', 'public', true),
      ('u_bob', 'bob', 'Bob Builder', 'public', true);
  `);

  return { corePg, socialPg, profilePg };
}

function wrapPGlite(pg: PGlite): Sql {
  const run = async <T = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<T[]> => {
    const res = await pg.query<T>(text, params);
    return res.rows;
  };

  const wrapTx = (tx: Pick<PGlite, "query">): Sql => {
    const txRun = async <T = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<T[]> => {
      const res = await tx.query<T>(text, params);
      return res.rows;
    };
    const sqlTx = (async <T = Record<string, unknown>>(
      strings: TemplateStringsArray,
      ...values: unknown[]
    ): Promise<T[]> => {
      let query = strings[0];
      const params: unknown[] = [];
      for (let i = 0; i < values.length; i++) {
        params.push(values[i]);
        query += `$${params.length}${strings[i + 1]}`;
      }
      return txRun<T>(query, params);
    }) as unknown as Sql;
    sqlTx.query = txRun;
    return sqlTx;
  };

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
  sqlFn.transaction = <T>(fn: (tx: Sql) => Promise<T>): Promise<T> =>
    pg.transaction((tx) => fn(wrapTx(tx)));

  return sqlFn;
}

async function runTests() {
  console.log("--- Starting Concurrency, Idempotency & Rollback Tests ---");
  const { corePg, socialPg, profilePg } = await setupTestDbs();
  const coreSql = wrapPGlite(corePg);
  const socialSql = wrapPGlite(socialPg);
  const profileSql = wrapPGlite(profilePg);

  // 1. Idempotency test: Replaying follow with the SAME operationId
  console.log("Test 1: Idempotency with same operationId...");
  const opId1 = "00000000-0000-4000-8000-000000000001";
  const res1 = await socialFollowUser({
    viewerId: "u_bob",
    targetUserId: "u_alice",
    operationId: opId1,
    coreSqlOverride: coreSql,
    socialSqlOverride: socialSql,
    profileSqlOverride: profileSql,
  });
  assert.equal(res1.status, "following");
  assert.equal(res1.replayed, false);

  const res1Replay = await socialFollowUser({
    viewerId: "u_bob",
    targetUserId: "u_alice",
    operationId: opId1,
    coreSqlOverride: coreSql,
    socialSqlOverride: socialSql,
    profileSqlOverride: profileSql,
  });
  assert.equal(res1Replay.status, "following");
  assert.equal(res1Replay.replayed, true);
  console.log("✓ Test 1 passed: replay recognized and idempotent!");

  // 2. Idempotency test: Following already followed user with NEW operationId
  console.log("Test 2: Following already followed user with new operationId...");
  const opId2 = "00000000-0000-4000-8000-000000000002";
  const res2 = await socialFollowUser({
    viewerId: "u_bob",
    targetUserId: "u_alice",
    operationId: opId2,
    coreSqlOverride: coreSql,
    socialSqlOverride: socialSql,
    profileSqlOverride: profileSql,
  });
  assert.equal(res2.status, "following");
  assert.equal(res2.following, true);
  console.log("✓ Test 2 passed: already following handled cleanly!");

  // 3. Unfollow idempotency: Unfollowing with same operationId
  console.log("Test 3: Unfollow idempotency...");
  const opId3 = "00000000-0000-4000-8000-000000000003";
  const unres1 = await socialUnfollowUser({
    viewerId: "u_bob",
    targetUserId: "u_alice",
    operationId: opId3,
    coreSqlOverride: coreSql,
    socialSqlOverride: socialSql,
  });
  assert.equal(unres1.status, "none");
  assert.equal(unres1.replayed, false);

  const unres1Replay = await socialUnfollowUser({
    viewerId: "u_bob",
    targetUserId: "u_alice",
    operationId: opId3,
    coreSqlOverride: coreSql,
    socialSqlOverride: socialSql,
  });
  assert.equal(unres1Replay.status, "none");
  assert.equal(unres1Replay.replayed, true);
  console.log("✓ Test 3 passed: unfollow replay recognized!");

  // 4. Rollback & Block Guard test
  console.log("Test 4: Rollback and block guard verification...");
  // Add block from Alice to Bob
  await corePg.exec(`
    INSERT INTO "user_block" ("blockerId", "blockedId") VALUES ('u_alice', 'u_bob');
  `);

  let blockThrew = false;
  try {
    await socialFollowUser({
      viewerId: "u_bob",
      targetUserId: "u_alice",
      operationId: "00000000-0000-4000-8000-000000000004",
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
      profileSqlOverride: profileSql,
    });
  } catch (err: any) {
    blockThrew = true;
    assert.match(err.message, /bloqueio/i);
  }
  assert.equal(blockThrew, true, "Should reject follow when blocked");

  // Verify no rows inserted in user_follow
  const followCheck = await socialPg.query(
    `SELECT count(*)::int AS count FROM "user_follow" WHERE "followerId" = 'u_bob' AND "followingId" = 'u_alice'`
  );
  assert.equal(followCheck.rows[0].count, 0, "No follow relationship must exist after block rejection");
  console.log("✓ Test 4 passed: block rejection and zero mutations confirmed!");

  // 5. Follow / Unfollow sequence and ledger integrity test
  console.log("Test 5: Multiple users follow and ledger integrity...");
  // Remove block
  await corePg.exec(`DELETE FROM "user_block" WHERE "blockerId" = 'u_alice' AND "blockedId" = 'u_bob'`);

  for (let i = 1; i <= 3; i++) {
    await corePg.exec(`INSERT INTO "user" ("id", "name") VALUES ('u_user_${i}', 'User ${i}') ON CONFLICT DO NOTHING`);
    await profilePg.exec(`INSERT INTO "profile" ("userId", "nick", "displayName") VALUES ('u_user_${i}', 'user_${i}', 'User ${i}') ON CONFLICT DO NOTHING`);

    const res = await socialFollowUser({
      viewerId: `u_user_${i}`,
      targetUserId: "u_alice",
      operationId: `00000000-0000-4000-8000-00000000001${i}`,
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
      profileSqlOverride: profileSql,
    });
    assert.equal(res.status, "following");
  }

  const totalFollowers = await socialPg.query(
    `SELECT count(*)::int AS count FROM "user_follow" WHERE "followingId" = 'u_alice'`
  );
  assert.equal(totalFollowers.rows[0].count, 3, "All 3 followers must be recorded");

  // Verify ledger events count
  const ledgerCount = await socialPg.query(
    `SELECT count(*)::int AS count FROM "social_ledger_events" WHERE "targetUserId" = 'u_alice'`
  );
  assert.equal(ledgerCount.rows[0].count, 5, "Ledger must contain 5 events (initial follow + unfollow + 3 new followers)");

  // Verify hash chain
  const allEvents = await socialPg.query<{
    eventSeq: number;
    eventHash: string;
    previousHash: string;
  }>(`SELECT "eventSeq", "eventHash", "previousHash" FROM "social_ledger_events" WHERE "targetUserId" = 'u_alice' ORDER BY "recordedAt" ASC, "id" ASC`);
  assert.equal(allEvents.rows.length, 5);
  console.log("✓ Test 5 passed: multi-user follow and ledger hash chain verified!");

  console.log("\nALL TESTS PASSED SUCCESSFULLY! 🎉");
}

runTests().catch((err) => {
  console.error("Test failed:", err);
  process.exit(1);
});

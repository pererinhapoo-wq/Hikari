import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { after, before, describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import type { Sql } from "@/lib/db";
import { verifyGlobalLedgerIntegrity } from "@/lib/social-ledger";
import { pendingMigrations } from "../../scripts/migration-plan.mjs";
import {
  executeAcceptFollowRequest,
  executeBlockUser,
  executeFollowUser,
  executeGetMyBlockedUsers,
  executeGetProfile,
  executeGetProfileFollowers,
  executeGetProfileFollowing,
  executeGetPublicProfile,
  executeGetPublicProfileBundle,
  executeGetPublicProfileFollowers,
  executeGetPublicProfileFollowing,
  executeGetReceivedFollowRequestsCount,
  executeGetUserBlockStatus,
  executeGetUserRelationship,
  executeRemoveFollower,
  executeSearchUsers,
  executeUnblockUser,
  executeUnfollowUser,
} from "@/lib/profile.functions";
import {
  executeCreateNotification,
  executeGetNotifications,
} from "@/lib/notifications.functions";

const OID_INT8 = 20;
const OID_DATE = 1082;
const OID_INTERVAL = 1186;
const identity = (v: string) => v;

function createSqlWrapper(
  executor: Pick<PGlite, "query">,
  pg?: PGlite,
): Sql {
  const run = async <T = Record<string, unknown>>(
    text: string,
    params: unknown[] = [],
  ): Promise<T[]> => {
    const res = await executor.query<T>(text, params);
    return res.rows;
  };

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
  if (pg) {
    sqlFn.transaction = <T>(fn: (tx: Sql) => Promise<T>) =>
      pg.transaction((tx) => fn(createSqlWrapper(tx)));
  }

  return sqlFn;
}

async function createIsolatedCorePGlite(): Promise<{ pg: PGlite; sql: Sql }> {
  const distDir = path.join(
    process.cwd(),
    "node_modules",
    "@electric-sql",
    "pglite",
    "dist",
  );
  const trgmPath = path.join(distDir, "pg_trgm.tar.gz");
  const resolvedPgTrgm = fs.existsSync(trgmPath)
    ? {
        name: "pg_trgm",
        setup: async () => ({
          bundlePath: pathToFileURL(trgmPath),
        }),
      }
    : pg_trgm;

  const pg = new PGlite({
    extensions: { pg_trgm: resolvedPgTrgm },
    parsers: {
      [OID_INT8]: Number,
      [OID_DATE]: identity,
      [OID_INTERVAL]: identity,
    },
  });
  await pg.waitReady;

  const migrationsDir = path.join(process.cwd(), "migrations");
  const files = fs
    .readdirSync(migrationsDir)
    .filter((file) => file.endsWith(".sql"));

  await pg.exec(
    "CREATE TABLE IF NOT EXISTS _migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
  );
  for (const { name, path: filePath } of pendingMigrations(
    files.map((f) => path.join(migrationsDir, f)),
    [],
  )) {
    const sqlContent = fs.readFileSync(filePath, "utf8");
    await pg.transaction(async (tx) => {
      await tx.exec(sqlContent);
      await tx.query("INSERT INTO _migrations (name) VALUES ($1)", [name]);
    });
  }

  // Isolamento estrito CORE × SOCIAL: garante que não exista fallback local para user_follow/user_follow_request no CORE.
  await pg.exec(`
    DROP TABLE IF EXISTS "user_follow_request" CASCADE;
    DROP TABLE IF EXISTS "user_follow" CASCADE;
  `);

  return { pg, sql: createSqlWrapper(pg, pg) };
}

async function createIsolatedSocialPGlite(): Promise<{ pg: PGlite; sql: Sql }> {
  const pg = new PGlite({
    parsers: {
      [OID_INT8]: Number,
      [OID_DATE]: identity,
      [OID_INTERVAL]: identity,
    },
  });
  await pg.waitReady;

  const socialDir = path.join(process.cwd(), "migrations", "social");
  const files = fs
    .readdirSync(socialDir)
    .filter((file) => file.endsWith(".sql"))
    .sort((a, b) => a.localeCompare(b));

  for (const file of files) {
    const sqlContent = fs.readFileSync(path.join(socialDir, file), "utf8");
    await pg.exec(sqlContent);
  }

  return { pg, sql: createSqlWrapper(pg, pg) };
}

async function createIsolatedProfilePGlite(): Promise<{ pg: PGlite; sql: Sql }> {
  const pg = new PGlite({
    parsers: {
      [OID_INT8]: Number,
      [OID_DATE]: identity,
      [OID_INTERVAL]: identity,
    },
  });
  await pg.waitReady;

  const profileMigration = fs.readFileSync(
    path.join(process.cwd(), "migrations", "profile", "0001_profile_base.sql"),
    "utf8",
  );
  await pg.exec(profileMigration);

  return { pg, sql: createSqlWrapper(pg, pg) };
}

describe("Bloqueio e Desbloqueio — Preservação de Relacionamentos de Seguidores (CORE × SOCIAL × PROFILE isolados)", () => {
  const runTag = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const userA = `user-a-blk-${runTag}`;
  const userB = `user-b-blk-${runTag}`;
  const userC = `user-c-blk-${runTag}`;

  const nickA = `alice_blk_${runTag}`;
  const nickB = `bob_blk_${runTag}`;
  const nickC = `carol_blk_${runTag}`;

  const allUsers = [userA, userB, userC];

  let corePg: PGlite;
  let socialPg: PGlite;
  let profilePg: PGlite;
  let coreSql: Sql;
  let socialSql: Sql;
  let profileSql: Sql;

  async function resetRelationships() {
    await coreSql.query(
      `DELETE FROM "notification"
       WHERE "userId" = ANY($1::text[])
          OR "actorId" = ANY($1::text[])`,
      [allUsers],
    );
    await coreSql.query(
      `DELETE FROM "core_social_outbox_events"
       WHERE "blockerId" = ANY($1::text[])
          OR "blockedId" = ANY($1::text[])`,
      [allUsers],
    );
    await coreSql.query(
      `DELETE FROM "user_block_generations"
       WHERE "blockerId" = ANY($1::text[])
          OR "blockedId" = ANY($1::text[])`,
      [allUsers],
    );
    await coreSql.query(
      `DELETE FROM "user_block"
       WHERE "blockerId" = ANY($1::text[])
          OR "blockedId" = ANY($1::text[])`,
      [allUsers],
    );
    await profileSql.query(
      `UPDATE "profile"
       SET "accountType" = 'public',
           "allowFollowers" = true,
           "privacyLists" = 'public',
           "privacyFavorites" = 'public',
           "privacyHistory" = 'public',
           "privacyComments" = 'public',
           "privacyFollowers" = 'public'
       WHERE "userId" = ANY($1::text[])`,
      [allUsers],
    );

    await socialSql.query(`DELETE FROM "social_outbox_events"`);
    await socialSql.query(
      `DELETE FROM "social_block_fences"
       WHERE "blockerId" = ANY($1::text[])
          OR "blockedId" = ANY($1::text[])`,
      [allUsers],
    );
    await socialSql.query(
      `DELETE FROM "user_follow_request"
       WHERE "requesterId" = ANY($1::text[])
          OR "targetId" = ANY($1::text[])`,
      [allUsers],
    );
    await socialSql.query(
      `DELETE FROM "user_follow"
       WHERE "followerId" = ANY($1::text[])
          OR "followingId" = ANY($1::text[])`,
      [allUsers],
    );
  }

  async function countRawFollows(followerId: string, followingId: string) {
    const rows = await socialSql<{ count: string }>`
      SELECT count(*)::text AS count
      FROM "user_follow"
      WHERE "followerId" = ${followerId}
        AND "followingId" = ${followingId}
    `;
    return Number(rows[0]?.count ?? "0");
  }

  async function countRawNewFollowerNotifications(userId: string, actorId: string) {
    const rows = await coreSql<{ count: string }>`
      SELECT count(*)::text AS count
      FROM "notification"
      WHERE "userId" = ${userId}
        AND "actorId" = ${actorId}
        AND "type" = 'new_follower'
    `;
    return Number(rows[0]?.count ?? "0");
  }

  before(async () => {
    const [core, social, profile] = await Promise.all([
      createIsolatedCorePGlite(),
      createIsolatedSocialPGlite(),
      createIsolatedProfilePGlite(),
    ]);
    corePg = core.pg;
    socialPg = social.pg;
    profilePg = profile.pg;
    coreSql = core.sql;
    socialSql = social.sql;
    profileSql = profile.sql;

    await coreSql.query(
      `INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
       VALUES
         ($1, 'Alice BlockTest', $2, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
         ($3, 'Bob BlockTest', $4, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
         ($5, 'Carol BlockTest', $6, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       ON CONFLICT ("id") DO NOTHING`,
      [
        userA,
        `${userA}@hikaritv.test`,
        userB,
        `${userB}@hikaritv.test`,
        userC,
        `${userC}@hikaritv.test`,
      ],
    );

    await coreSql.query(
      `INSERT INTO "profile" (
         "userId", "nick", "displayName", "accountType", "allowFollowers",
         "privacyLists", "privacyFavorites", "privacyHistory", "privacyComments", "privacyFollowers"
       )
       VALUES
         ($1, $2, 'Alice BlockTest', 'public', true, 'public', 'public', 'public', 'public', 'public'),
         ($3, $4, 'Bob BlockTest', 'public', true, 'public', 'public', 'public', 'public', 'public'),
         ($5, $6, 'Carol BlockTest', 'public', true, 'public', 'public', 'public', 'public', 'public')
       ON CONFLICT ("userId") DO UPDATE SET
         "nick" = EXCLUDED."nick"`,
      [userA, nickA, userB, nickB, userC, nickC],
    );

    await profileSql.query(
      `INSERT INTO "profile" (
         "userId", "nick", "displayName", "accountType", "allowFollowers",
         "privacyLists", "privacyFavorites", "privacyHistory", "privacyComments", "privacyFollowers"
       )
       VALUES
         ($1, $2, 'Alice BlockTest', 'public', true, 'public', 'public', 'public', 'public', 'public'),
         ($3, $4, 'Bob BlockTest', 'public', true, 'public', 'public', 'public', 'public', 'public'),
         ($5, $6, 'Carol BlockTest', 'public', true, 'public', 'public', 'public', 'public', 'public')
       ON CONFLICT ("userId") DO UPDATE SET
         "nick" = EXCLUDED."nick"`,
      [userA, nickA, userB, nickB, userC, nickC],
    );

    await resetRelationships();
  });

  after(async () => {
    await resetRelationships();
    await profileSql.query(`DELETE FROM "profile" WHERE "userId" = ANY($1::text[])`, [
      allUsers,
    ]);
    await coreSql.query(`DELETE FROM "profile" WHERE "userId" = ANY($1::text[])`, [
      allUsers,
    ]);
    await coreSql.query(`DELETE FROM "user" WHERE "id" = ANY($1::text[])`, [
      allUsers,
    ]);
    await profilePg.close();
    await socialPg.close();
    await corePg.close();
  });

  it("Cenário A — Seguidor mútuo A↔B: bloqueio suspende visibilidade e desbloqueio restaura automaticamente sem recriar vínculo nem disparar notificação", async () => {
    await resetRelationships();

    // 1. Antes do bloqueio: A segue B e B segue A
    await executeFollowUser(coreSql, userA, userB, socialSql, undefined, profileSql);
    await executeFollowUser(coreSql, userB, userA, socialSql, undefined, profileSql);

    assert.equal(await countRawFollows(userA, userB), 1);
    assert.equal(await countRawFollows(userB, userA), 1);
    assert.equal((await executeGetProfile(coreSql, userA, socialSql, undefined, profileSql)).followersCount, 1);
    assert.equal((await executeGetProfile(coreSql, userA, socialSql, undefined, profileSql)).followingCount, 1);
    assert.equal((await executeGetProfile(coreSql, userB, socialSql, undefined, profileSql)).followersCount, 1);
    assert.equal((await executeGetProfile(coreSql, userB, socialSql, undefined, profileSql)).followingCount, 1);

    // Garante notificação prévia antes do bloqueio
    assert.equal(await countRawNewFollowerNotifications(userA, userB), 1);
    assert.equal(await countRawNewFollowerNotifications(userB, userA), 1);

    // 2. A bloqueia B
    const blockRes = await executeBlockUser(coreSql, userA, userB, socialSql, undefined, profileSql);
    assert.equal(blockRes.success, true);

    // A operação nova grava o bloqueio somente no SOCIAL, não no CORE legado.
    assert.equal(
      (await coreSql<{ count: string }>`
        SELECT count(*)::text AS count
        FROM "user_block"
        WHERE "blockerId" = ${userA} AND "blockedId" = ${userB}
      `)[0]?.count,
      "0",
    );
    assert.equal(
      (await coreSql<{ count: string }>`
        SELECT count(*)::text AS count
        FROM "user_block_generations"
        WHERE "blockerId" = ${userA} AND "blockedId" = ${userB}
      `)[0]?.count,
      "0",
    );
    assert.equal(
      (await coreSql<{ count: string }>`
        SELECT count(*)::text AS count
        FROM "core_social_outbox_events"
        WHERE "blockerId" = ${userA} AND "blockedId" = ${userB}
      `)[0]?.count,
      "0",
    );
    const activeFence = await socialSql<{ lastProcessedGeneration: string | number; active: boolean }>`
      SELECT "lastProcessedGeneration", "active"
      FROM "social_block_fences"
      WHERE "blockerId" = ${userA} AND "blockedId" = ${userB}
    `;
    assert.equal(activeFence[0]?.active, true);
    assert.equal(Number(activeFence[0]?.lastProcessedGeneration), 1);

    // Registros em user_follow permanecem intactos no SOCIAL
    assert.equal(await countRawFollows(userA, userB), 1);
    assert.equal(await countRawFollows(userB, userA), 1);

    // Notificações mútuas foram limpas no bloqueio
    assert.equal(await countRawNewFollowerNotifications(userA, userB), 0);
    assert.equal(await countRawNewFollowerNotifications(userB, userA), 0);

    // 3. Durante o bloqueio: visibilidade e contagens ficam completamente ocultas
    const profADuring = await executeGetProfile(coreSql, userA, socialSql, undefined, profileSql);
    const profBDuring = await executeGetProfile(coreSql, userB, socialSql, undefined, profileSql);
    assert.equal(profADuring.followersCount, 0);
    assert.equal(profADuring.followingCount, 0);
    assert.equal(profBDuring.followersCount, 0);
    assert.equal(profBDuring.followingCount, 0);

    const myFollowersADuring = await executeGetProfileFollowers(
      coreSql,
      userA,
      undefined,
      socialSql,
      profileSql,
    );
    const myFollowingADuring = await executeGetProfileFollowing(
      coreSql,
      userA,
      undefined,
      socialSql,
      profileSql,
    );
    const myFollowersBDuring = await executeGetProfileFollowers(
      coreSql,
      userB,
      undefined,
      socialSql,
      profileSql,
    );
    const myFollowingBDuring = await executeGetProfileFollowing(
      coreSql,
      userB,
      undefined,
      socialSql,
      profileSql,
    );
    assert.equal(myFollowersADuring.total, 0);
    assert.equal(myFollowersADuring.items.length, 0);
    assert.equal(myFollowingADuring.total, 0);
    assert.equal(myFollowingADuring.items.length, 0);
    assert.equal(myFollowersBDuring.total, 0);
    assert.equal(myFollowingBDuring.total, 0);

    const pubBForA = await executeGetPublicProfile(coreSql, nickB, userA, socialSql, profileSql);
    assert.equal(pubBForA.isBlocked, true);
    assert.equal(pubBForA.isBlockedByMe, true);
    assert.equal(pubBForA.isFollowing, false);
    assert.equal(pubBForA.isFollowedBy, false);
    assert.equal(pubBForA.followersCount, 0);
    assert.equal(pubBForA.followingCount, 0);

    const pubAForB = await executeGetPublicProfile(coreSql, nickA, userB, socialSql, profileSql);
    assert.equal(pubAForB.isBlocked, true);
    assert.equal(pubAForB.isBlockedByTarget, true);
    assert.equal(pubAForB.isFollowing, false);
    assert.equal(pubAForB.isFollowedBy, false);
    assert.equal(pubAForB.followersCount, 0);
    assert.equal(pubAForB.followingCount, 0);

    const bundleBForA = await executeGetPublicProfileBundle(
      coreSql,
      nickB,
      userA,
      socialSql,
      profileSql,
      undefined,
      coreSql,
    );
    assert.equal(bundleBForA.profile.followersCount, 0);
    assert.equal(bundleBForA.profile.followingCount, 0);
    assert.equal(bundleBForA.profile.isFollowing, false);
    assert.equal(bundleBForA.profile.isFollowedBy, false);

    // Terceiro C vendo perfis públicos de A e B também não vê o vínculo suspenso
    const bundleBForC = await executeGetPublicProfileBundle(
      coreSql,
      nickB,
      userC,
      socialSql,
      profileSql,
      undefined,
      coreSql,
    );
    const bundleAForC = await executeGetPublicProfileBundle(
      coreSql,
      nickA,
      userC,
      socialSql,
      profileSql,
      undefined,
      coreSql,
    );
    assert.equal(bundleBForC.profile.followersCount, 0);
    assert.equal(bundleBForC.profile.followingCount, 0);
    assert.equal(bundleAForC.profile.followersCount, 0);
    assert.equal(bundleAForC.profile.followingCount, 0);

    const pubFollowersBForC = await executeGetPublicProfileFollowers(
      coreSql,
      userB,
      userC,
      undefined,
      socialSql,
      profileSql,
    );
    const pubFollowingBForC = await executeGetPublicProfileFollowing(
      coreSql,
      userB,
      userC,
      undefined,
      socialSql,
      profileSql,
    );
    assert.equal(pubFollowersBForC.total, 0);
    assert.equal(pubFollowersBForC.items.length, 0);
    assert.equal(pubFollowingBForC.total, 0);
    assert.equal(pubFollowingBForC.items.length, 0);

    await assert.rejects(
      () =>
        executeGetPublicProfileFollowers(coreSql, userB, userA, undefined, socialSql, profileSql),
      /privada/i,
    );
    await assert.rejects(
      () =>
        executeGetPublicProfileFollowing(coreSql, userA, userB, undefined, socialSql, profileSql),
      /privada/i,
    );

    const relAB = await executeGetUserRelationship(coreSql, userA, userB, socialSql, profileSql);
    const relBA = await executeGetUserRelationship(coreSql, userB, userA, socialSql, profileSql);
    assert.equal(relAB.isBlocked, true);
    assert.equal(relAB.isFollowing, false);
    assert.equal(relAB.isFollowedBy, false);
    assert.equal(relAB.relationStatus, "none");
    assert.equal(relBA.isBlocked, true);
    assert.equal(relBA.isFollowing, false);
    assert.equal(relBA.isFollowedBy, false);

    const searchFromA = await executeSearchUsers(
      coreSql,
      userA,
      { query: nickB },
      socialSql,
      profileSql,
    );
    const searchFromB = await executeSearchUsers(
      coreSql,
      userB,
      { query: nickA },
      socialSql,
      profileSql,
    );
    assert.equal(searchFromA.some((u) => u.userId === userB), false);
    assert.equal(searchFromB.some((u) => u.userId === userA), false);

    // Notificação bloqueada não entra na criação nem na leitura (inclusive pré-existente)
    const blockedReplyAttempt = await executeCreateNotification(coreSql, {
      userId: userA,
      actorId: userB,
      type: "comment_reply",
      message: "Bloqueado não entra",
    }, socialSql);

    assert.equal(blockedReplyAttempt.success, false);
    assert.equal(blockedReplyAttempt.reason, "blocked_user");
    const notifsDuring = await executeGetNotifications(
      coreSql,
      userA,
      undefined,
      socialSql,
      undefined,
      profileSql,
    );
    assert.equal(
      notifsDuring.notifications.some((n) => n.actorId === userB),
      false,
    );

    // 4. A desbloqueia B desativando a cerca no SOCIAL.
    const unblockRes = await executeUnblockUser(coreSql, userA, userB, socialSql);
    assert.equal(unblockRes.success, true);

    const blockStatusAfter = await executeGetUserBlockStatus(socialSql, userA, userB);
    assert.equal(blockStatusAfter.isBlocked, false);
    assert.equal((await executeGetMyBlockedUsers(socialSql, userA, profileSql)).length, 0);
    const inactiveFence = await socialSql<{ lastProcessedGeneration: string | number; active: boolean }>`
      SELECT "lastProcessedGeneration", "active"
      FROM "social_block_fences"
      WHERE "blockerId" = ${userA} AND "blockedId" = ${userB}
    `;
    assert.equal(inactiveFence[0]?.active, false);
    assert.equal(Number(inactiveFence[0]?.lastProcessedGeneration), 1);
    assert.equal(
      (await coreSql<{ count: string }>`
        SELECT count(*)::text AS count
        FROM "user_block"
        WHERE "blockerId" = ${userA} AND "blockedId" = ${userB}
      `)[0]?.count,
      "0",
    );

    // 5. Após desbloqueio: os dois relacionamentos reaparecem automaticamente em TODAS as 10 superfícies
    const profAAfter = await executeGetProfile(coreSql, userA, socialSql, undefined, profileSql);
    const profBAfter = await executeGetProfile(coreSql, userB, socialSql, undefined, profileSql);
    assert.equal(profAAfter.followersCount, 1);
    assert.equal(profAAfter.followingCount, 1);
    assert.equal(profBAfter.followersCount, 1);
    assert.equal(profBAfter.followingCount, 1);

    const followersAAfter = await executeGetProfileFollowers(
      coreSql,
      userA,
      undefined,
      socialSql,
      profileSql,
    );
    const followingAAfter = await executeGetProfileFollowing(
      coreSql,
      userA,
      undefined,
      socialSql,
      profileSql,
    );
    assert.equal(followersAAfter.total, 1);
    assert.equal(followersAAfter.items[0]?.userId, userB);
    assert.equal(followersAAfter.items[0]?.isFollowing, true);
    assert.equal(followingAAfter.total, 1);
    assert.equal(followingAAfter.items[0]?.userId, userB);
    assert.equal(followingAAfter.items[0]?.followsViewer, true);

    const pubBForAAfter = await executeGetPublicProfile(
      coreSql,
      nickB,
      userA,
      socialSql,
      profileSql,
    );
    assert.equal(pubBForAAfter.isBlocked, false);
    assert.equal(pubBForAAfter.isFollowing, true);
    assert.equal(pubBForAAfter.isFollowedBy, true);
    assert.equal(pubBForAAfter.followersCount, 1);
    assert.equal(pubBForAAfter.followingCount, 1);

    const bundleBForAAfter = await executeGetPublicProfileBundle(
      coreSql,
      nickB,
      userA,
      socialSql,
      profileSql,
      undefined,
      coreSql,
    );
    assert.equal(bundleBForAAfter.profile.isBlocked, false);
    assert.equal(bundleBForAAfter.profile.isFollowing, true);
    assert.equal(bundleBForAAfter.profile.isFollowedBy, true);
    assert.equal(bundleBForAAfter.profile.followersCount, 1);
    assert.equal(bundleBForAAfter.profile.followingCount, 1);

    const pubFollowersBForAAfter = await executeGetPublicProfileFollowers(
      coreSql,
      userB,
      userA,
      undefined,
      socialSql,
      profileSql,
    );
    const pubFollowingBForAAfter = await executeGetPublicProfileFollowing(
      coreSql,
      userB,
      userA,
      undefined,
      socialSql,
      profileSql,
    );
    assert.equal(pubFollowersBForAAfter.total, 1);
    assert.equal(pubFollowersBForAAfter.items[0]?.userId, userA);
    assert.equal(pubFollowingBForAAfter.total, 1);
    assert.equal(pubFollowingBForAAfter.items[0]?.userId, userA);

    const relABAfter = await executeGetUserRelationship(
      coreSql,
      userA,
      userB,
      socialSql,
      profileSql,
    );
    assert.equal(relABAfter.isBlocked, false);
    assert.equal(relABAfter.isFollowing, true);
    assert.equal(relABAfter.isFollowedBy, true);
    assert.equal(relABAfter.relationStatus, "following");

    const searchFromAAfter = await executeSearchUsers(
      coreSql,
      userA,
      { query: nickB },
      socialSql,
      profileSql,
    );
    const foundB = searchFromAAfter.find((u) => u.userId === userB);
    assert.ok(foundB);
    assert.equal(foundB.isFollowing, true);

    const postUnblockReply = await executeCreateNotification(coreSql, {
      userId: userA,
      actorId: userB,
      type: "comment_reply",
      message: "Resposta após desbloqueio",
    }, socialSql);

    assert.equal(postUnblockReply.success, true);

    const notifsAfterA = await executeGetNotifications(
      coreSql,
      userA,
      undefined,
      socialSql,
      undefined,
      profileSql,
    );
    const notifsAfterB = await executeGetNotifications(
      coreSql,
      userB,
      undefined,
      socialSql,
      undefined,
      profileSql,
    );
    const replyFromBAfter = notifsAfterA.notifications.find(
      (n) => n.actorId === userB && n.type === "comment_reply",
    );
    assert.ok(replyFromBAfter);
    assert.equal(replyFromBAfter.isFollowingActor, true);

    // Nenhuma notificação de novo seguidor deve ser recriada pelo desbloqueio
    assert.equal(
      notifsAfterA.notifications.some((n) => n.type === "new_follower"),
      false,
    );
    assert.equal(
      notifsAfterB.notifications.some((n) => n.type === "new_follower"),
      false,
    );
    assert.equal(await countRawNewFollowerNotifications(userA, userB), 0);
    assert.equal(await countRawNewFollowerNotifications(userB, userA), 0);
  });

  it("Cenário B — Seguidor unilateral A→B: bloqueio e desbloqueio preservam apenas A→B sem criar B→A", async () => {
    await resetRelationships();

    await executeFollowUser(coreSql, userA, userB, socialSql, undefined, profileSql);
    assert.equal(await countRawFollows(userA, userB), 1);
    assert.equal(await countRawFollows(userB, userA), 0);

    await executeBlockUser(coreSql, userA, userB, socialSql, undefined, profileSql);
    assert.equal((await executeGetProfile(coreSql, userB, socialSql, undefined, profileSql)).followersCount, 0);
    assert.equal((await executeGetProfile(coreSql, userA, socialSql, undefined, profileSql)).followingCount, 0);

    await executeUnblockUser(coreSql, userA, userB, socialSql);

    const profA = await executeGetProfile(coreSql, userA, socialSql, undefined, profileSql);
    const profB = await executeGetProfile(coreSql, userB, socialSql, undefined, profileSql);
    assert.equal(profA.followingCount, 1);
    assert.equal(profA.followersCount, 0);
    assert.equal(profB.followersCount, 1);
    assert.equal(profB.followingCount, 0);

    const relAB = await executeGetUserRelationship(coreSql, userA, userB, socialSql, profileSql);
    assert.equal(relAB.isFollowing, true);
    assert.equal(relAB.isFollowedBy, false);
    assert.equal(relAB.relationStatus, "following");
    assert.equal(await countRawFollows(userB, userA), 0);
  });

  it("Cenário C — Unfollow manual e remoção de seguidor não são restaurados ao desbloquear", async () => {
    await resetRelationships();

    // Subcaso C1: A segue B, deixa de seguir manualmente antes do bloqueio, depois bloqueia e desbloqueia
    await executeFollowUser(coreSql, userA, userB, socialSql, undefined, profileSql);
    await executeUnfollowUser(coreSql, userA, userB, socialSql);
    assert.equal(await countRawFollows(userA, userB), 0);

    await executeBlockUser(coreSql, userA, userB, socialSql, undefined, profileSql);
    await executeUnblockUser(coreSql, userA, userB, socialSql);
    assert.equal(await countRawFollows(userA, userB), 0);
    assert.equal(
      (await executeGetUserRelationship(coreSql, userA, userB, socialSql, profileSql)).isFollowing,
      false,
    );

    // Subcaso C2: A↔B mútuo, A bloqueia B, unfollow/removeFollower remove fisicamente user_follow, depois desbloqueia
    await executeFollowUser(coreSql, userA, userB, socialSql, undefined, profileSql);
    await executeFollowUser(coreSql, userB, userA, socialSql, undefined, profileSql);
    await executeBlockUser(coreSql, userA, userB, socialSql, undefined, profileSql);

    await executeUnfollowUser(coreSql, userA, userB, socialSql);
    await executeRemoveFollower(coreSql, userA, userB, socialSql);

    assert.equal(await countRawFollows(userA, userB), 0);
    assert.equal(await countRawFollows(userB, userA), 0);

    await executeUnblockUser(coreSql, userA, userB, socialSql);

    const relAfter = await executeGetUserRelationship(coreSql, userA, userB, socialSql, profileSql);
    assert.equal(relAfter.isFollowing, false);
    assert.equal(relAfter.isFollowedBy, false);
    assert.equal((await executeGetProfile(coreSql, userA, socialSql, undefined, profileSql)).followersCount, 0);
    assert.equal((await executeGetProfile(coreSql, userA, socialSql, undefined, profileSql)).followingCount, 0);
    assert.equal((await executeGetProfile(coreSql, userB, socialSql, undefined, profileSql)).followersCount, 0);
    assert.equal((await executeGetProfile(coreSql, userB, socialSql, undefined, profileSql)).followingCount, 0);
  });

  it("Cenário D — Bloqueio reverso (B bloqueia A): A continua oculto até B desbloquear e A não consegue desbloquear por B", async () => {
    await resetRelationships();

    await executeFollowUser(coreSql, userA, userB, socialSql, undefined, profileSql);
    await executeFollowUser(coreSql, userB, userA, socialSql, undefined, profileSql);

    // B bloqueia A
    await executeBlockUser(coreSql, userB, userA, socialSql, undefined, profileSql);

    // A tenta "desbloquear" B -> não apaga o bloqueio criado por B
    await executeUnblockUser(coreSql, userA, userB, socialSql);
    const statusStillBlocked = await executeGetUserBlockStatus(socialSql, userA, userB);
    assert.equal(statusStillBlocked.isBlocked, true);
    assert.equal(statusStillBlocked.isBlockedByTarget, true);
    assert.equal((await executeGetProfile(coreSql, userA, socialSql, undefined, profileSql)).followersCount, 0);
    assert.equal((await executeGetProfile(coreSql, userB, socialSql, undefined, profileSql)).followersCount, 0);

    // B desbloqueia A -> vínculos preservados voltam normalmente
    await executeUnblockUser(coreSql, userB, userA, socialSql);
    assert.equal(
      (await executeGetUserBlockStatus(socialSql, userA, userB)).isBlocked,
      false,
    );
    assert.equal((await executeGetProfile(coreSql, userA, socialSql, undefined, profileSql)).followersCount, 1);
    assert.equal((await executeGetProfile(coreSql, userA, socialSql, undefined, profileSql)).followingCount, 1);
    assert.equal((await executeGetProfile(coreSql, userB, socialSql, undefined, profileSql)).followersCount, 1);
    assert.equal((await executeGetProfile(coreSql, userB, socialSql, undefined, profileSql)).followingCount, 1);

    // Bloqueio mútuo: A bloqueia B e B bloqueia A -> B desbloquear A não libera até A também desbloquear B
    await executeBlockUser(coreSql, userA, userB, socialSql, undefined, profileSql);
    await executeBlockUser(coreSql, userB, userA, socialSql, undefined, profileSql);
    await executeUnblockUser(coreSql, userB, userA, socialSql);

    assert.equal(
      (await executeGetUserBlockStatus(socialSql, userA, userB)).isBlocked,
      true,
    );
    assert.equal((await executeGetProfile(coreSql, userA, socialSql, undefined, profileSql)).followersCount, 0);
    assert.equal((await executeGetProfile(coreSql, userB, socialSql, undefined, profileSql)).followersCount, 0);

    await executeUnblockUser(coreSql, userA, userB, socialSql);
    assert.equal(
      (await executeGetUserBlockStatus(socialSql, userA, userB)).isBlocked,
      false,
    );
    assert.equal((await executeGetProfile(coreSql, userA, socialSql, undefined, profileSql)).followersCount, 1);
    assert.equal((await executeGetProfile(coreSql, userB, socialSql, undefined, profileSql)).followersCount, 1);
  });

  it("Cenário E — Segurança durante bloqueio, solicitações pendentes limpas e isolamento com terceiros (C)", async () => {
    await resetRelationships();

    // B com conta privada envia/recebe solicitações antes do bloqueio
    await profileSql.query(
      `UPDATE "profile" SET "accountType" = 'private' WHERE "userId" = $1`,
      [userB],
    );

    // C segue A e B (terceiro legítimo sem bloqueio)
    await executeFollowUser(coreSql, userC, userA, socialSql, undefined, profileSql);
    await socialSql.query(
      `INSERT INTO "user_follow" ("followerId", "followingId", "createdAt")
       VALUES ($1, $2, CURRENT_TIMESTAMP)
       ON CONFLICT ("followerId", "followingId") DO NOTHING`,
      [userC, userB],
    );

    // A envia solicitação pendente para B (conta privada)
    const reqRes = await executeFollowUser(coreSql, userA, userB, socialSql, undefined, profileSql);
    assert.equal(reqRes.status, "requested");
    assert.equal(
      (await executeGetReceivedFollowRequestsCount(coreSql, userB, socialSql)).count,
      1,
    );

    // A bloqueia B -> solicitação pendente é removida fisicamente no SOCIAL
    await executeBlockUser(coreSql, userA, userB, socialSql, undefined, profileSql);
    assert.equal(
      (await executeGetReceivedFollowRequestsCount(coreSql, userB, socialSql)).count,
      0,
    );

    // Durante bloqueio: tentativas de seguir ou aceitar solicitação são bloqueadas
    await assert.rejects(
      () => executeFollowUser(coreSql, userA, userB, socialSql, undefined, profileSql),
      /bloqueio/i,
    );
    await assert.rejects(
      () => executeFollowUser(coreSql, userB, userA, socialSql, undefined, profileSql),
      /bloqueio/i,
    );
    await assert.rejects(
      () => executeAcceptFollowRequest(coreSql, userB, userA, socialSql, undefined, profileSql),
      /bloque/i,
    );

    // Contagem de A inclui apenas C (não B), mesmo se B seguisse A antes
    await socialSql.query(
      `INSERT INTO "user_follow" ("followerId", "followingId", "createdAt")
       VALUES ($1, $2, CURRENT_TIMESTAMP)
       ON CONFLICT ("followerId", "followingId") DO NOTHING`,
      [userB, userA],
    );

    const profADuring = await executeGetProfile(coreSql, userA, socialSql, undefined, profileSql);
    const followersADuring = await executeGetProfileFollowers(
      coreSql,
      userA,
      undefined,
      socialSql,
      profileSql,
    );
    assert.equal(profADuring.followersCount, 1);
    assert.equal(followersADuring.total, 1);
    assert.deepEqual(
      followersADuring.items.map((item) => item.userId),
      [userC],
    );

    // Notificações de C para A continuam indicando que C segue / A não vê B
    await executeCreateNotification(coreSql, {
      userId: userA,
      actorId: userC,
      type: "comment_reply",
      message: "Carol respondeu",
    }, socialSql);

    await executeFollowUser(coreSql, userA, userC, socialSql, undefined, profileSql);
    const notifsAfter = await executeGetNotifications(
      coreSql,
      userA,
      undefined,
      socialSql,
      undefined,
      profileSql,
    );
    const notifC = notifsAfter.notifications.find((n) => n.actorId === userC);
    assert.ok(notifC);
    assert.equal(notifC.isFollowingActor, true);

    // Após desbloqueio, solicitação pendente que existia antes NÃO volta; apenas user_follow legítimo (B→A) volta
    await executeUnblockUser(coreSql, userA, userB, socialSql);
    assert.equal(
      (await executeGetReceivedFollowRequestsCount(coreSql, userB, socialSql)).count,
      0,
    );

    const followersAAfter = await executeGetProfileFollowers(
      coreSql,
      userA,
      undefined,
      socialSql,
      profileSql,
    );
    assert.equal(followersAAfter.total, 2);
    const followerIds = followersAAfter.items.map((item) => item.userId).sort();
    assert.deepEqual(followerIds, [userB, userC].sort());

    const relABFinal = await executeGetUserRelationship(
      coreSql,
      userA,
      userB,
      socialSql,
      profileSql,
    );
    assert.equal(relABFinal.hasPendingRequestFromViewer, false);
    assert.equal(relABFinal.isFollowing, false);
    assert.equal(relABFinal.isFollowedBy, true);

    const ledgerIntegrity = await verifyGlobalLedgerIntegrity(socialSql);
    assert.equal(ledgerIntegrity.valid, true);
    assert.ok(ledgerIntegrity.totalEvents > 0);

  it("mantém o perfil carregável quando o banco SOCIAL está indisponível", async () => {
    const unavailableSocialSql = (async () => {
      throw new Error('relation "social_block_fences" does not exist');
    }) as unknown as Sql;

    const profile = await executeGetProfile(
      coreSql,
      userA,
      unavailableSocialSql,
      undefined,
      profileSql,
    );

    assert.equal(profile.userId, userA);
    assert.equal(profile.followersCount, 0);
    assert.equal(profile.followingCount, 0);
  });
  });
});

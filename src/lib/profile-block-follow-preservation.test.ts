import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { dbSource, getSql, type Sql } from "@/lib/db";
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

describe("Bloqueio e Desbloqueio — Preservação de Relacionamentos de Seguidores", () => {
  const runTag = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const userA = `user-a-blk-${runTag}`;
  const userB = `user-b-blk-${runTag}`;
  const userC = `user-c-blk-${runTag}`;

  const nickA = `alice_blk_${runTag}`;
  const nickB = `bob_blk_${runTag}`;
  const nickC = `carol_blk_${runTag}`;

  const allUsers = [userA, userB, userC];

  async function resetRelationships(sql: Sql) {
    await sql.query(
      `DELETE FROM "notification"
       WHERE "userId" = ANY($1::text[])
          OR "actorId" = ANY($1::text[])`,
      [allUsers],
    );
    await sql.query(
      `DELETE FROM "user_follow_request"
       WHERE "requesterId" = ANY($1::text[])
          OR "targetId" = ANY($1::text[])`,
      [allUsers],
    );
    await sql.query(
      `DELETE FROM "user_follow"
       WHERE "followerId" = ANY($1::text[])
          OR "followingId" = ANY($1::text[])`,
      [allUsers],
    );
    await sql.query(
      `DELETE FROM "user_block"
       WHERE "blockerId" = ANY($1::text[])
          OR "blockedId" = ANY($1::text[])`,
      [allUsers],
    );
    await sql.query(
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
  }

  async function countRawFollows(sql: Sql, followerId: string, followingId: string) {
    const rows = await sql<{ count: string }>`
      SELECT count(*)::text AS count
      FROM "user_follow"
      WHERE "followerId" = ${followerId}
        AND "followingId" = ${followingId}
    `;
    return Number(rows[0]?.count ?? "0");
  }

  async function countRawNewFollowerNotifications(
    sql: Sql,
    userId: string,
    actorId: string,
  ) {
    const rows = await sql<{ count: string }>`
      SELECT count(*)::text AS count
      FROM "notification"
      WHERE "userId" = ${userId}
        AND "actorId" = ${actorId}
        AND "type" = 'new_follower'
    `;
    return Number(rows[0]?.count ?? "0");
  }

  before(async () => {
    if (dbSource !== "pglite") return;
    const sql = await getSql();

    await sql.query(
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

    await sql.query(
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
      [
        userA,
        nickA,
        userB,
        nickB,
        userC,
        nickC,
      ],
    );

    await resetRelationships(sql);
  });

  after(async () => {
    if (dbSource !== "pglite") return;
    const sql = await getSql();
    await resetRelationships(sql);
    await sql.query(`DELETE FROM "profile" WHERE "userId" = ANY($1::text[])`, [allUsers]);
    await sql.query(`DELETE FROM "user" WHERE "id" = ANY($1::text[])`, [allUsers]);
  });

  it("Cenário A — Seguidor mútuo A↔B: bloqueio suspende visibilidade e desbloqueio restaura automaticamente sem recriar vínculo nem disparar notificação", async (t) => {
    if (dbSource !== "pglite") return t.skip("Executável apenas em PGlite isolado.");
    const sql = await getSql();
    await resetRelationships(sql);

    // 1. Antes do bloqueio: A segue B e B segue A
    await executeFollowUser(sql, userA, userB);
    await executeFollowUser(sql, userB, userA);

    assert.equal(await countRawFollows(sql, userA, userB), 1);
    assert.equal(await countRawFollows(sql, userB, userA), 1);
    assert.equal((await executeGetProfile(sql, userA)).followersCount, 1);
    assert.equal((await executeGetProfile(sql, userA)).followingCount, 1);
    assert.equal((await executeGetProfile(sql, userB)).followersCount, 1);
    assert.equal((await executeGetProfile(sql, userB)).followingCount, 1);

    // Garante notificação prévia antes do bloqueio
    const notifBeforeA = await countRawNewFollowerNotifications(sql, userA, userB);
    const notifBeforeB = await countRawNewFollowerNotifications(sql, userB, userA);
    assert.equal(notifBeforeA, 1);
    assert.equal(notifBeforeB, 1);

    // 2. A bloqueia B
    const blockRes = await executeBlockUser(sql, userA, userB);
    assert.equal(blockRes.success, true);

    // Registros em user_follow permanecem intactos no banco
    assert.equal(await countRawFollows(sql, userA, userB), 1);
    assert.equal(await countRawFollows(sql, userB, userA), 1);

    // Notificações mútuas foram limpas no bloqueio
    assert.equal(await countRawNewFollowerNotifications(sql, userA, userB), 0);
    assert.equal(await countRawNewFollowerNotifications(sql, userB, userA), 0);

    // 3. Durante o bloqueio: visibilidade e contagens ficam completamente ocultas
    const profADuring = await executeGetProfile(sql, userA);
    const profBDuring = await executeGetProfile(sql, userB);
    assert.equal(profADuring.followersCount, 0);
    assert.equal(profADuring.followingCount, 0);
    assert.equal(profBDuring.followersCount, 0);
    assert.equal(profBDuring.followingCount, 0);

    const myFollowersADuring = await executeGetProfileFollowers(sql, userA);
    const myFollowingADuring = await executeGetProfileFollowing(sql, userA);
    const myFollowersBDuring = await executeGetProfileFollowers(sql, userB);
    const myFollowingBDuring = await executeGetProfileFollowing(sql, userB);
    assert.equal(myFollowersADuring.total, 0);
    assert.equal(myFollowersADuring.items.length, 0);
    assert.equal(myFollowingADuring.total, 0);
    assert.equal(myFollowingADuring.items.length, 0);
    assert.equal(myFollowersBDuring.total, 0);
    assert.equal(myFollowingBDuring.total, 0);

    const pubBForA = await executeGetPublicProfile(sql, nickB, userA);
    assert.equal(pubBForA.isBlocked, true);
    assert.equal(pubBForA.isBlockedByMe, true);
    assert.equal(pubBForA.isFollowing, false);
    assert.equal(pubBForA.isFollowedBy, false);
    assert.equal(pubBForA.followersCount, 0);
    assert.equal(pubBForA.followingCount, 0);

    const pubAForB = await executeGetPublicProfile(sql, nickA, userB);
    assert.equal(pubAForB.isBlocked, true);
    assert.equal(pubAForB.isBlockedByTarget, true);
    assert.equal(pubAForB.isFollowing, false);
    assert.equal(pubAForB.isFollowedBy, false);
    assert.equal(pubAForB.followersCount, 0);
    assert.equal(pubAForB.followingCount, 0);

    const bundleBForA = await executeGetPublicProfileBundle(sql, nickB, userA);
    assert.equal(bundleBForA.profile.followersCount, 0);
    assert.equal(bundleBForA.profile.followingCount, 0);
    assert.equal(bundleBForA.profile.isFollowing, false);
    assert.equal(bundleBForA.profile.isFollowedBy, false);

    // Terceiro C vendo perfis públicos de A e B também não vê o vínculo suspenso
    const bundleBForC = await executeGetPublicProfileBundle(sql, nickB, userC);
    const bundleAForC = await executeGetPublicProfileBundle(sql, nickA, userC);
    assert.equal(bundleBForC.profile.followersCount, 0);
    assert.equal(bundleBForC.profile.followingCount, 0);
    assert.equal(bundleAForC.profile.followersCount, 0);
    assert.equal(bundleAForC.profile.followingCount, 0);

    const pubFollowersBForC = await executeGetPublicProfileFollowers(sql, userB, userC);
    const pubFollowingBForC = await executeGetPublicProfileFollowing(sql, userB, userC);
    assert.equal(pubFollowersBForC.total, 0);
    assert.equal(pubFollowersBForC.items.length, 0);
    assert.equal(pubFollowingBForC.total, 0);
    assert.equal(pubFollowingBForC.items.length, 0);

    await assert.rejects(
      () => executeGetPublicProfileFollowers(sql, userB, userA),
      /privada/i,
    );
    await assert.rejects(
      () => executeGetPublicProfileFollowing(sql, userA, userB),
      /privada/i,
    );

    const relAB = await executeGetUserRelationship(sql, userA, userB);
    const relBA = await executeGetUserRelationship(sql, userB, userA);
    assert.equal(relAB.isBlocked, true);
    assert.equal(relAB.isFollowing, false);
    assert.equal(relAB.isFollowedBy, false);
    assert.equal(relAB.relationStatus, "none");
    assert.equal(relBA.isBlocked, true);
    assert.equal(relBA.isFollowing, false);
    assert.equal(relBA.isFollowedBy, false);

    const searchFromA = await executeSearchUsers(sql, userA, { query: nickB });
    const searchFromB = await executeSearchUsers(sql, userB, { query: nickA });
    assert.equal(searchFromA.some((u) => u.userId === userB), false);
    assert.equal(searchFromB.some((u) => u.userId === userA), false);

    // Notificação bloqueada não entra na leitura
    await executeCreateNotification(sql, {
      userId: userA,
      actorId: userB,
      type: "comment_reply",
      message: "Bloqueado não entra",
    });
    const notifsDuring = await executeGetNotifications(sql, userA);
    assert.equal(notifsDuring.notifications.some((n) => n.actorId === userB), false);

    // 4. A desbloqueia B (somente remove de user_block)
    const unblockRes = await executeUnblockUser(sql, userA, userB);
    assert.equal(unblockRes.success, true);

    const blockStatusAfter = await executeGetUserBlockStatus(sql, userA, userB);
    assert.equal(blockStatusAfter.isBlocked, false);
    assert.equal((await executeGetMyBlockedUsers(sql, userA)).length, 0);

    // 5. Após desbloqueio: os dois relacionamentos reaparecem automaticamente
    assert.equal((await executeGetProfile(sql, userA)).followersCount, 1);
    assert.equal((await executeGetProfile(sql, userA)).followingCount, 1);
    assert.equal((await executeGetProfile(sql, userB)).followersCount, 1);
    assert.equal((await executeGetProfile(sql, userB)).followingCount, 1);

    const followersAAfter = await executeGetProfileFollowers(sql, userA);
    const followingAAfter = await executeGetProfileFollowing(sql, userA);
    assert.equal(followersAAfter.total, 1);
    assert.equal(followersAAfter.items[0]?.userId, userB);
    assert.equal(followingAAfter.total, 1);
    assert.equal(followingAAfter.items[0]?.userId, userB);

    const pubBForAAfter = await executeGetPublicProfileBundle(sql, nickB, userA);
    assert.equal(pubBForAAfter.profile.isBlocked, false);
    assert.equal(pubBForAAfter.profile.isFollowing, true);
    assert.equal(pubBForAAfter.profile.isFollowedBy, true);
    assert.equal(pubBForAAfter.profile.followersCount, 1);
    assert.equal(pubBForAAfter.profile.followingCount, 1);

    const relABAfter = await executeGetUserRelationship(sql, userA, userB);
    assert.equal(relABAfter.isBlocked, false);
    assert.equal(relABAfter.isFollowing, true);
    assert.equal(relABAfter.isFollowedBy, true);
    assert.equal(relABAfter.relationStatus, "following");

    // Nenhuma notificação de novo seguidor deve ser criada pelo desbloqueio
    assert.equal(await countRawNewFollowerNotifications(sql, userA, userB), 0);
    assert.equal(await countRawNewFollowerNotifications(sql, userB, userA), 0);
  });

  it("Cenário B — Seguidor unilateral A→B: bloqueio e desbloqueio preservam apenas A→B sem criar B→A", async (t) => {
    if (dbSource !== "pglite") return t.skip("Executável apenas em PGlite isolado.");
    const sql = await getSql();
    await resetRelationships(sql);

    await executeFollowUser(sql, userA, userB);
    assert.equal(await countRawFollows(sql, userA, userB), 1);
    assert.equal(await countRawFollows(sql, userB, userA), 0);

    await executeBlockUser(sql, userA, userB);
    assert.equal((await executeGetProfile(sql, userB)).followersCount, 0);
    assert.equal((await executeGetProfile(sql, userA)).followingCount, 0);

    await executeUnblockUser(sql, userA, userB);

    const profA = await executeGetProfile(sql, userA);
    const profB = await executeGetProfile(sql, userB);
    assert.equal(profA.followingCount, 1);
    assert.equal(profA.followersCount, 0);
    assert.equal(profB.followersCount, 1);
    assert.equal(profB.followingCount, 0);

    const relAB = await executeGetUserRelationship(sql, userA, userB);
    assert.equal(relAB.isFollowing, true);
    assert.equal(relAB.isFollowedBy, false);
    assert.equal(relAB.relationStatus, "following");
    assert.equal(await countRawFollows(sql, userB, userA), 0);
  });

  it("Cenário C — Unfollow manual e remoção de seguidor não são restaurados ao desbloquear", async (t) => {
    if (dbSource !== "pglite") return t.skip("Executável apenas em PGlite isolado.");
    const sql = await getSql();
    await resetRelationships(sql);

    // Subcaso C1: A segue B, deixa de seguir manualmente antes do bloqueio, depois bloqueia e desbloqueia
    await executeFollowUser(sql, userA, userB);
    await executeUnfollowUser(sql, userA, userB);
    assert.equal(await countRawFollows(sql, userA, userB), 0);

    await executeBlockUser(sql, userA, userB);
    await executeUnblockUser(sql, userA, userB);
    assert.equal(await countRawFollows(sql, userA, userB), 0);
    assert.equal((await executeGetUserRelationship(sql, userA, userB)).isFollowing, false);

    // Subcaso C2: A↔B mútuo, A bloqueia B, unfollow/removeFollower remove fisicamente user_follow, depois desbloqueia
    await executeFollowUser(sql, userA, userB);
    await executeFollowUser(sql, userB, userA);
    await executeBlockUser(sql, userA, userB);

    await executeUnfollowUser(sql, userA, userB);
    await executeRemoveFollower(sql, userA, userB);

    assert.equal(await countRawFollows(sql, userA, userB), 0);
    assert.equal(await countRawFollows(sql, userB, userA), 0);

    await executeUnblockUser(sql, userA, userB);

    const relAfter = await executeGetUserRelationship(sql, userA, userB);
    assert.equal(relAfter.isFollowing, false);
    assert.equal(relAfter.isFollowedBy, false);
    assert.equal((await executeGetProfile(sql, userA)).followersCount, 0);
    assert.equal((await executeGetProfile(sql, userA)).followingCount, 0);
    assert.equal((await executeGetProfile(sql, userB)).followersCount, 0);
    assert.equal((await executeGetProfile(sql, userB)).followingCount, 0);
  });

  it("Cenário D — Bloqueio reverso (B bloqueia A): A continua oculto até B desbloquear e A não consegue desbloquear por B", async (t) => {
    if (dbSource !== "pglite") return t.skip("Executável apenas em PGlite isolado.");
    const sql = await getSql();
    await resetRelationships(sql);

    await executeFollowUser(sql, userA, userB);
    await executeFollowUser(sql, userB, userA);

    // B bloqueia A
    await executeBlockUser(sql, userB, userA);

    // A tenta "desbloquear" B -> não apaga o bloqueio criado por B
    await executeUnblockUser(sql, userA, userB);
    const statusStillBlocked = await executeGetUserBlockStatus(sql, userA, userB);
    assert.equal(statusStillBlocked.isBlocked, true);
    assert.equal(statusStillBlocked.isBlockedByTarget, true);
    assert.equal((await executeGetProfile(sql, userA)).followersCount, 0);
    assert.equal((await executeGetProfile(sql, userB)).followersCount, 0);

    // B desbloqueia A -> vínculos preservados voltam normalmente
    await executeUnblockUser(sql, userB, userA);
    assert.equal((await executeGetUserBlockStatus(sql, userA, userB)).isBlocked, false);
    assert.equal((await executeGetProfile(sql, userA)).followersCount, 1);
    assert.equal((await executeGetProfile(sql, userA)).followingCount, 1);
    assert.equal((await executeGetProfile(sql, userB)).followersCount, 1);
    assert.equal((await executeGetProfile(sql, userB)).followingCount, 1);

    // Bloqueio mútuo: A bloqueia B e B bloqueia A -> B desbloquear A não libera até A também desbloquear B
    await executeBlockUser(sql, userA, userB);
    await executeBlockUser(sql, userB, userA);
    await executeUnblockUser(sql, userB, userA);

    assert.equal((await executeGetUserBlockStatus(sql, userA, userB)).isBlocked, true);
    assert.equal((await executeGetProfile(sql, userA)).followersCount, 0);
    assert.equal((await executeGetProfile(sql, userB)).followersCount, 0);

    await executeUnblockUser(sql, userA, userB);
    assert.equal((await executeGetUserBlockStatus(sql, userA, userB)).isBlocked, false);
    assert.equal((await executeGetProfile(sql, userA)).followersCount, 1);
    assert.equal((await executeGetProfile(sql, userB)).followersCount, 1);
  });

  it("Cenário E — Segurança durante bloqueio, solicitações pendentes limpas e isolamento com terceiros (C)", async (t) => {
    if (dbSource !== "pglite") return t.skip("Executável apenas em PGlite isolado.");
    const sql = await getSql();
    await resetRelationships(sql);

    // B com conta privada envia/recebe solicitações antes do bloqueio
    await sql.query(
      `UPDATE "profile" SET "accountType" = 'private' WHERE "userId" = $1`,
      [userB],
    );

    // C segue A e B (terceiro legítimo sem bloqueio)
    await executeFollowUser(sql, userC, userA);
    await sql.query(
      `INSERT INTO "user_follow" ("followerId", "followingId", "createdAt")
       VALUES ($1, $2, CURRENT_TIMESTAMP)
       ON CONFLICT ("followerId", "followingId") DO NOTHING`,
      [userC, userB],
    );

    // A envia solicitação pendente para B (conta privada)
    const reqRes = await executeFollowUser(sql, userA, userB);
    assert.equal(reqRes.status, "requested");
    assert.equal((await executeGetReceivedFollowRequestsCount(sql, userB)).count, 1);

    // A bloqueia B -> solicitação pendente é removida fisicamente
    await executeBlockUser(sql, userA, userB);
    assert.equal((await executeGetReceivedFollowRequestsCount(sql, userB)).count, 0);

    // Durante bloqueio: tentativas de seguir ou aceitar solicitação são bloqueadas
    await assert.rejects(
      () => executeFollowUser(sql, userA, userB),
      /bloqueio/i,
    );
    await assert.rejects(
      () => executeFollowUser(sql, userB, userA),
      /bloqueio/i,
    );
    await assert.rejects(
      () => executeAcceptFollowRequest(sql, userB, userA),
      /bloque/i,
    );

    // Contagem de A inclui apenas C (não B), mesmo se B seguisse A antes
    await sql.query(
      `INSERT INTO "user_follow" ("followerId", "followingId", "createdAt")
       VALUES ($1, $2, CURRENT_TIMESTAMP)
       ON CONFLICT ("followerId", "followingId") DO NOTHING`,
      [userB, userA],
    );

    const profADuring = await executeGetProfile(sql, userA);
    const followersADuring = await executeGetProfileFollowers(sql, userA);
    assert.equal(profADuring.followersCount, 1);
    assert.equal(followersADuring.total, 1);
    assert.deepEqual(
      followersADuring.items.map((item) => item.userId),
      [userC],
    );

    // Notificações de C para A continuam indicando que C segue / A não vê B
    await executeCreateNotification(sql, {
      userId: userA,
      actorId: userC,
      type: "comment_reply",
      message: "Carol respondeu",
    });
    await executeFollowUser(sql, userA, userC);
    const notifsAfter = await executeGetNotifications(sql, userA);
    const notifC = notifsAfter.notifications.find((n) => n.actorId === userC);
    assert.ok(notifC);
    assert.equal(notifC.isFollowingActor, true);

    // Após desbloqueio, solicitação pendente que existia antes NÃO volta; apenas user_follow legítimo (B→A) volta
    await executeUnblockUser(sql, userA, userB);
    assert.equal((await executeGetReceivedFollowRequestsCount(sql, userB)).count, 0);

    const followersAAfter = await executeGetProfileFollowers(sql, userA);
    assert.equal(followersAAfter.total, 2);
    const followerIds = followersAAfter.items.map((item) => item.userId).sort();
    assert.deepEqual(followerIds, [userB, userC].sort());

    const relABFinal = await executeGetUserRelationship(sql, userA, userB);
    assert.equal(relABFinal.hasPendingRequestFromViewer, false);
    assert.equal(relABFinal.isFollowing, false);
    assert.equal(relABFinal.isFollowedBy, true);
  });
});

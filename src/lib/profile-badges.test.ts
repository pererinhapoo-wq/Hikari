import { describe, it } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToString } from "react-dom/server";

import { getSql, type Sql } from "./db";
import { isAuthorizedAdminAccount } from "./auth/admin-guard";
import { PERERINHA_USER_ID } from "./identity/pererinha";
import {
  executeGetAccountProfileBundle,
  executeGetProfile,
  executeGetPublicProfile,
  executeGetPublicProfileBundle,
  executeSetUserBadge,
  isMissingBadgeColumnError,
} from "./profile.functions";
import { UserBadges } from "../components/ui/UserBadges";
import { ProfileIdentityHeader } from "../components/profile/ProfileIdentityHeader";

describe("Hikari Profile Badges System (H, ADMIN, HIKARI NEXUS)", () => {
  it("aplies migration 0053_profile_badges preserving role, isVerified, and seeded Pererinha", async () => {
    const sql = await getSql();

    const cols = await sql<{ column_name: string; is_nullable: string }>`
      select column_name, is_nullable
      from information_schema.columns
      where table_name = 'profile'
        and column_name in ('badgeH', 'badgeAdmin', 'badgeNexus')
      order by column_name
    `;
    assert.deepEqual(
      cols.map((c) => c.column_name),
      ["badgeAdmin", "badgeH", "badgeNexus"],
    );
    for (const col of cols) {
      assert.equal(col.is_nullable, "NO");
    }

    await sql`delete from "profile" where "userId" = 'pererinha_id'`;
    await sql`delete from "user" where "id" = 'pererinha_id'`;
    await sql`
      insert into "user" ("id", "name", "email", "emailVerified")
      values (${PERERINHA_USER_ID}, 'Matheus Pererinha', 'pererinhapoo@gmail.com', true)
      on conflict ("id") do nothing
    `;
    await sql`
      insert into "profile" ("userId", "nick", "displayName", "bio", "accountType", "isVerified")
      values (${PERERINHA_USER_ID}, 'pererinha', 'Matheus Pererinha', 'Criador do Hikari Animes.', 'public', true)
      on conflict ("userId") do nothing
    `;

    const pererinhaProfile = await executeGetProfile(sql, PERERINHA_USER_ID);
    assert.equal(pererinhaProfile.nick, "pererinha");
    assert.equal(pererinhaProfile.isVerified, true);
    assert.equal(pererinhaProfile.badgeH, false);
    assert.equal(pererinhaProfile.badgeAdmin, false);
    assert.equal(pererinhaProfile.badgeNexus, false);
  });

  it("grants and revokes H, ADMIN, and HIKARI NEXUS independently and persists across profile loaders", async () => {
    const sql = await getSql();
    const adminId = "badge_test_admin_1";
    const targetId = "badge_test_target_1";

    await sql`delete from "profile" where "userId" in (${adminId}, ${targetId})`;
    await sql`delete from "user" where "id" in (${adminId}, ${targetId})`;

    await sql`
      insert into "user" ("id", "name", "email", "emailVerified")
      values
        (${adminId}, 'Admin Tester', 'badge-admin-tester@hikari.test', true),
        (${targetId}, 'Target Member', 'badge-target-tester@hikari.test', true)
    `;

    await sql`
      insert into "profile" ("userId", "nick", "displayName", "role", "isVerified", "accountType")
      values
        (${adminId}, 'badge_admin_tester', 'Admin Tester', 'admin', false, 'public'),
        (${targetId}, 'badge_target_tester', 'Target Member', 'user', true, 'public')
    `;

    try {
      // 1. Conceder H sem afetar ADMIN ou NEXUS
      const resH = await executeSetUserBadge(
        sql,
        { userId: adminId, email: "badge-admin-tester@hikari.test" },
        { targetUserId: targetId, badge: "H", enabled: true },
      );
      assert.equal(resH.badgeH, true);
      assert.equal(resH.badgeAdmin, false);
      assert.equal(resH.badgeNexus, false);

      // 2. Conceder ADMIN sem afetar H ou NEXUS e sem alterar profile.role
      const resAdmin = await executeSetUserBadge(
        sql,
        { userId: adminId },
        { targetUserId: targetId, badge: "ADMIN", enabled: true },
      );
      assert.equal(resAdmin.badgeH, true);
      assert.equal(resAdmin.badgeAdmin, true);
      assert.equal(resAdmin.badgeNexus, false);

      const roleAfterAdminBadge = await sql<{ role: string; isVerified: boolean }>`
        select "role", "isVerified" from "profile" where "userId" = ${targetId}
      `;
      assert.equal(roleAfterAdminBadge[0]?.role, "user");
      assert.equal(roleAfterAdminBadge[0]?.isVerified, true);

      // 3. Conceder HIKARI NEXUS
      const resNexus = await executeSetUserBadge(
        sql,
        { userId: adminId },
        { targetUserId: targetId, badge: "NEXUS", enabled: true },
      );
      assert.equal(resNexus.badgeH, true);
      assert.equal(resNexus.badgeAdmin, true);
      assert.equal(resNexus.badgeNexus, true);

      // 4. Verificar persistência em executeGetProfile, executeGetPublicProfile e executeGetPublicProfileBundle
      const ownProfile = await executeGetProfile(sql, targetId);
      assert.equal(ownProfile.badgeH, true);
      assert.equal(ownProfile.badgeAdmin, true);
      assert.equal(ownProfile.badgeNexus, true);

      const pubAsAnon = await executeGetPublicProfile(sql, "badge_target_tester", null);
      assert.equal(pubAsAnon.badgeH, true);
      assert.equal(pubAsAnon.badgeAdmin, true);
      assert.equal(pubAsAnon.badgeNexus, true);
      assert.equal(pubAsAnon.canManageBadges, false);

      const bundleAsAdmin = await executeGetPublicProfileBundle(
        sql,
        "badge_target_tester",
        adminId,
      );
      assert.equal(bundleAsAdmin.profile.badgeH, true);
      assert.equal(bundleAsAdmin.profile.badgeAdmin, true);
      assert.equal(bundleAsAdmin.profile.badgeNexus, true);
      assert.equal(bundleAsAdmin.profile.canManageBadges, true);

      // 5. Retirar somente selo ADMIN
      const resRevokeAdmin = await executeSetUserBadge(
        sql,
        { userId: adminId },
        { targetUserId: targetId, badge: "ADMIN", enabled: false },
      );
      assert.equal(resRevokeAdmin.badgeH, true);
      assert.equal(resRevokeAdmin.badgeAdmin, false);
      assert.equal(resRevokeAdmin.badgeNexus, true);
    } finally {
      await sql`delete from "profile" where "userId" in (${adminId}, ${targetId})`;
      await sql`delete from "user" where "id" in (${adminId}, ${targetId})`;
    }
  });

  it("enforces canonical server authorization and guarantees badgeAdmin never grants admin privileges", async () => {
    const sql = await getSql();
    const commonUserId = "badge_test_common_user";
    const otherUserId = "badge_test_other_user";

    await sql`delete from "profile" where "userId" in (${commonUserId}, ${otherUserId})`;
    await sql`delete from "user" where "id" in (${commonUserId}, ${otherUserId})`;

    await sql`
      insert into "user" ("id", "name", "email", "emailVerified")
      values
        (${commonUserId}, 'Common With Diamond', 'common-diamond@hikari.test', true),
        (${otherUserId}, 'Other Member', 'other-member@hikari.test', true)
    `;

    // Usuário comum que recebeu visualmente o diamante ADMIN (badgeAdmin = true), mas role continua 'user'
    await sql`
      insert into "profile" ("userId", "nick", "displayName", "role", "badgeAdmin", "accountType")
      values
        (${commonUserId}, 'common_diamond', 'Common With Diamond', 'user', true, 'public'),
        (${otherUserId}, 'other_member', 'Other Member', 'user', false, 'public')
    `;

    try {
      // badgeAdmin=true NÃO autoriza acesso admin
      const authCheck = await isAuthorizedAdminAccount({
        userId: commonUserId,
        email: "common-diamond@hikari.test",
        profileRole: "user",
      });
      assert.equal(authCheck, false);

      const devUserCheck = await isAuthorizedAdminAccount({
        userId: "dev-user",
        email: "dev@example.com",
        profileRole: "admin",
      });
      assert.equal(devUserCheck, false);

      // Usuário comum com badgeAdmin=true não vê ações administrativas no perfil de terceiros
      const publicView = await executeGetPublicProfile(sql, "other_member", commonUserId);
      assert.equal(publicView.canManageBadges, false);

      // Tentativa direta de alterar o próprio selo deve falhar no servidor
      await assert.rejects(
        () =>
          executeSetUserBadge(
            sql,
            { userId: commonUserId, email: "common-diamond@hikari.test" },
            { targetUserId: commonUserId, badge: "NEXUS", enabled: true },
          ),
        /Acesso negado/,
      );

      // Tentativa direta de alterar selo de terceiro deve falhar no servidor
      await assert.rejects(
        () =>
          executeSetUserBadge(
            sql,
            { userId: commonUserId, email: "common-diamond@hikari.test" },
            { targetUserId: otherUserId, badge: "H", enabled: true },
          ),
        /Acesso negado/,
      );

      // Tentativa via dev-user deve falhar no servidor
      await assert.rejects(
        () =>
          executeSetUserBadge(
            sql,
            { userId: "dev-user", email: "dev@example.com" },
            { targetUserId: otherUserId, badge: "H", enabled: true },
          ),
        /Acesso negado/,
      );

      // Pererinha oficial é reconhecida pela regra canônica via allowlist de e-mail
      const officialPererinhaAuth = await isAuthorizedAdminAccount({
        userId: PERERINHA_USER_ID,
        email: "pererinhapoo@gmail.com",
        profileRole: "user",
      });
      assert.equal(officialPererinhaAuth, true);
    } finally {
      await sql`delete from "profile" where "userId" in (${commonUserId}, ${otherUserId})`;
      await sql`delete from "user" where "id" in (${commonUserId}, ${otherUserId})`;
    }
  });

  it("renders UserBadges and ProfileIdentityHeader cleanly while keeping Pererinha crown-only", () => {
    const emptyHtml = renderToString(React.createElement(UserBadges, {}));
    assert.equal(emptyHtml, "");

    const allBadgesHtml = renderToString(
      React.createElement(UserBadges, {
        badgeH: true,
        badgeAdmin: true,
        badgeNexus: true,
      }),
    );
    assert.match(allBadgesHtml, /\/assets\/badges\/h-emblem\.webp/);
    assert.match(allBadgesHtml, /\/assets\/badges\/admin-diamond\.webp/);
    assert.match(allBadgesHtml, /\/assets\/badges\/nexus-emblem\.webp/);
    assert.match(allBadgesHtml, /hikari-badge-sheen-h/);
    assert.match(allBadgesHtml, /hikari-badge-sheen-admin/);
    assert.match(allBadgesHtml, /hikari-badge-sheen-nexus/);
    assert.match(allBadgesHtml, /width="24" height="24"/);
    assert.doesNotMatch(allBadgesHtml, /mix-blend/);

    const pererinhaHeaderHtml = renderToString(
      React.createElement(ProfileIdentityHeader, {
        name: "Matheus Pererinha",
        nick: "pererinha",
        bio: "Criador do Hikari Animes.",
        image: null,
        isOwner: false,
        followersCount: 10,
        followingCount: 5,
        favorites: [],
        onOpenFollowers: () => {},
        onOpenFollowing: () => {},
        userId: PERERINHA_USER_ID,
        email: "pererinhapoo@gmail.com",
        badgeH: false,
        badgeAdmin: false,
        badgeNexus: false,
      }),
    );
    assert.match(pererinhaHeaderHtml, /Pererinha/);
    assert.match(pererinhaHeaderHtml, /pererinha-name-base/);
    assert.doesNotMatch(pererinhaHeaderHtml, /\/assets\/badges\/h-emblem\.webp/);
    assert.doesNotMatch(pererinhaHeaderHtml, /\/assets\/badges\/admin-diamond\.webp/);
    assert.doesNotMatch(pererinhaHeaderHtml, /\/assets\/badges\/nexus-emblem\.webp/);

    const memberHeaderHtml = renderToString(
      React.createElement(ProfileIdentityHeader, {
        name: "Ren Member",
        nick: "ren_member",
        bio: "Bio",
        image: null,
        isOwner: false,
        followersCount: 1,
        followingCount: 2,
        favorites: [],
        onOpenFollowers: () => {},
        onOpenFollowing: () => {},
        userId: "ren_id",
        badgeH: true,
        badgeAdmin: false,
        badgeNexus: true,
        canManageBadges: true,
        onToggleBadge: () => {},
      }),
    );
    assert.match(memberHeaderHtml, /\/assets\/badges\/h-emblem\.webp/);
    assert.match(memberHeaderHtml, /\/assets\/badges\/nexus-emblem\.webp/);
    assert.doesNotMatch(memberHeaderHtml, /\/assets\/badges\/admin-diamond\.webp/);
    // Garante remoção do botão duplicado "Verificar" ao lado do nome
    assert.doesNotMatch(memberHeaderHtml, />Verificar</);
  });

  it("falls back safely on SQLSTATE 42703 missing badge columns while preserving bio, followers, following, and favorites", async () => {
    const realSql = await getSql();
    const targetId = "resilience_test_target";
    const followerId = "resilience_test_follower";

    await realSql`delete from "user_follow" where "followerId" in (${targetId}, ${followerId}) or "followingId" in (${targetId}, ${followerId})`;
    await realSql`delete from "user_favorite" where "userId" in (${targetId}, ${followerId})`;
    await realSql`delete from "user_anime_tracking" where "userId" in (${targetId}, ${followerId})`;
    await realSql`delete from "profile" where "userId" in (${targetId}, ${followerId})`;
    await realSql`delete from "user" where "id" in (${targetId}, ${followerId})`;

    await realSql`
      insert into "user" ("id", "name", "email", "emailVerified")
      values
        (${targetId}, 'Resilience User', 'resilience@hikari.test', true),
        (${followerId}, 'Resilience Follower', 'follower@hikari.test', true)
    `;

    await realSql`
      insert into "profile" ("userId", "nick", "displayName", "bio", "role", "isVerified", "accountType", "badgeH")
      values
        (${targetId}, 'resilience_user', 'Resilience User', 'Bio preservada no fallback.', 'admin', true, 'public', true),
        (${followerId}, 'resilience_follower', 'Resilience Follower', 'Follower bio', 'user', false, 'public', false)
    `;

    await realSql`
      insert into "user_follow" ("followerId", "followingId")
      values (${followerId}, ${targetId}), (${targetId}, ${followerId})
    `;

    await realSql`
      insert into "catalog_anime" ("id", "title")
      values ('21', 'One Piece')
      on conflict ("id") do nothing
    `;
    await realSql`
      insert into "catalog_character" ("id", "name")
      values ('40', 'Monkey D. Luffy')
      on conflict ("id") do nothing
    `;

    await realSql`
      insert into "user_favorite" ("id", "userId", "targetType", "animeId", "characterId", "position")
      values
        ('fav_res_1', ${targetId}, 'anime', '21', null, 0),
        ('fav_res_2', ${targetId}, 'character', null, '40', 0)
    `;

    // Wrapper que simula banco ainda sem as colunas da migração 0053
    const createSimulatedPre0053Sql = (): Sql => {
      const fn = (strings: TemplateStringsArray, ...values: unknown[]) => {
        const text = strings.join(" ");
        if (/\bp\."badge(H|Admin|Nexus)"/.test(text) || /\bupdate "profile"/i.test(text)) {
          const err = new Error('column p.badgeH does not exist') as Error & { code?: string };
          err.code = "42703";
          return Promise.reject(err);
        }
        return realSql(strings, ...values);
      };
      const wrapped = fn as unknown as Sql;
      wrapped.query = (queryText: string, params?: unknown[]) => {
        if (/\bp\."badge(H|Admin|Nexus)"/.test(queryText) || /\bupdate "profile"/i.test(queryText)) {
          const err = new Error('column "badgeH" does not exist') as Error & { code?: string };
          err.code = "42703";
          return Promise.reject(err);
        }
        return realSql.query(queryText, params);
      };
      return wrapped;
    };

    try {
      const pre0053Sql = createSimulatedPre0053Sql();

      assert.equal(
        isMissingBadgeColumnError(Object.assign(new Error('column p.badgeH does not exist'), { code: "42703" })),
        true,
      );
      assert.equal(
        isMissingBadgeColumnError(Object.assign(new Error('column p.bio does not exist'), { code: "42703" })),
        false,
      );
      assert.equal(
        isMissingBadgeColumnError(Object.assign(new Error('connect ECONNREFUSED'), { code: "ECONNREFUSED" })),
        false,
      );

      // 1. Account bundle funciona com bio, seguidores, seguindo e favoritos mesmo sem 0053
      const accBundle = await executeGetAccountProfileBundle(pre0053Sql, targetId);
      assert.equal(accBundle.profile.nick, "resilience_user");
      assert.equal(accBundle.profile.bio, "Bio preservada no fallback.");
      assert.equal(accBundle.profile.followersCount, 1);
      assert.equal(accBundle.profile.followingCount, 1);
      assert.equal(accBundle.profile.badgeH, false);
      assert.equal(accBundle.profile.badgeAdmin, false);
      assert.equal(accBundle.profile.badgeNexus, false);
      assert.equal(accBundle.favoritesGrouped.anime.length, 1);
      assert.equal(accBundle.favoritesGrouped.character.length, 1);
      assert.equal(accBundle.sectionErrors, undefined);

      // 2. Public bundle funciona com bio, seguidores, seguindo e favoritos mesmo sem 0053
      const pubBundle = await executeGetPublicProfileBundle(pre0053Sql, "resilience_user", null);
      assert.equal(pubBundle.profile.nick, "resilience_user");
      assert.equal(pubBundle.profile.bio, "Bio preservada no fallback.");
      assert.equal(pubBundle.profile.followersCount, 1);
      assert.equal(pubBundle.profile.followingCount, 1);
      assert.equal(pubBundle.profile.badgeH, false);
      assert.equal(pubBundle.favoritesGrouped.anime.length, 1);
      assert.equal(pubBundle.favoritesGrouped.character.length, 1);
      assert.equal(pubBundle.sectionErrors, undefined);

      // 3. Alterar selos sem 0053 deve falhar com mensagem explícita de migração
      await assert.rejects(
        () =>
          executeSetUserBadge(
            pre0053Sql,
            { userId: targetId, email: "resilience@hikari.test" },
            { targetUserId: followerId, badge: "H", enabled: true },
          ),
        /0053_profile_badges\.sql/,
      );

      // 4. Isolamento de falha parcial: erro em favoritos não apaga perfil, seguidores ou bio
      const partialFailSql = ((strings: TemplateStringsArray, ...values: unknown[]) => {
        const text = strings.join(" ");
        if (text.includes('"user_favorite"')) {
          return Promise.reject(new Error("simulated favorites failure"));
        }
        return realSql(strings, ...values);
      }) as unknown as Sql;
      partialFailSql.query = (queryText: string, params?: unknown[]) => {
        if (queryText.includes('"user_favorite"')) {
          return Promise.reject(new Error("simulated favorites failure"));
        }
        return realSql.query(queryText, params);
      };

      const accPartial = await executeGetAccountProfileBundle(partialFailSql, targetId);
      assert.equal(accPartial.profile.bio, "Bio preservada no fallback.");
      assert.equal(accPartial.profile.followersCount, 1);
      assert.equal(accPartial.profile.badgeH, true);
      assert.equal(accPartial.sectionErrors?.favorites, true);
      assert.equal(accPartial.sectionErrors?.requests, undefined);

      const pubPartial = await executeGetPublicProfileBundle(partialFailSql, "resilience_user", null);
      assert.equal(pubPartial.profile.bio, "Bio preservada no fallback.");
      assert.equal(pubPartial.profile.followersCount, 1);
      assert.equal(pubPartial.profile.badgeH, true);
      assert.equal(pubPartial.sectionErrors?.favorites, true);

      // 5. Erro real de conexão continua propagando em vez de virar "Perfil não encontrado"
      const brokenConnSql = (() =>
        Promise.reject(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }))) as unknown as Sql;
      brokenConnSql.query = () =>
        Promise.reject(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }));

      await assert.rejects(
        () => executeGetPublicProfileBundle(brokenConnSql, "resilience_user", null),
        /ECONNREFUSED/,
      );
      await assert.rejects(
        () => executeGetAccountProfileBundle(brokenConnSql, targetId),
        /ECONNREFUSED/,
      );
    } finally {
      await realSql`delete from "user_follow" where "followerId" in (${targetId}, ${followerId}) or "followingId" in (${targetId}, ${followerId})`;
      await realSql`delete from "user_favorite" where "userId" in (${targetId}, ${followerId})`;
      await realSql`delete from "user_anime_tracking" where "userId" in (${targetId}, ${followerId})`;
      await realSql`delete from "profile" where "userId" in (${targetId}, ${followerId})`;
      await realSql`delete from "user" where "id" in (${targetId}, ${followerId})`;
    }
  });
});


import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import React from "react";
import { renderToString } from "react-dom/server";
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from "@tanstack/react-router";

import { PGlite } from "@electric-sql/pglite";
import { getSql, type Sql } from "./db";
import { resolveVerifiedPresentation, PERERINHA_USER_ID } from "./identity/pererinha";
import {
  executeGetAccountProfileBundle,
  executeGetProfile,
  executeGetPublicProfile,
  executeGetPublicProfileBundle,
  executeGetPublicProfileFollowers,
  executeGetPublicProfileFollowing,
  executeSearchUsers,
  executeSetUserBadge,
} from "./profile.functions";
import {
  BlueVerifiedError,
  VERIFIED_BLUE_LOG_KEY_PREFIX,
  executeSetBlueVerified,
  isMissingVerifiedBlueColumnError,
  listVerifiedBlueAuditLogs,
} from "./verified-badge.server";
import { loadAllSettingsFromDb } from "./settings/settings.server";
import {
  handleAdminUsersPatch,
  queryAdminUsersFromDb,
} from "../routes/api/admin/users";
import { VerifiedBadge } from "../components/ui/VerifiedBadge";
import { UserBadges } from "../components/ui/UserBadges";
import { ProfileIdentityHeader } from "../components/profile/ProfileIdentityHeader";
import { ProfileConnectionsModal } from "../components/profile/ProfileConnectionsModal";

function wrapPGliteAsSql(pg: PGlite): Sql {
  const wrapExec = (exec: Pick<PGlite, "query">): Sql => {
    const fn = (async <T = Record<string, unknown>>(
      strings: TemplateStringsArray,
      ...values: unknown[]
    ): Promise<T[]> => {
      let query = strings[0];
      const params: unknown[] = [];
      for (let i = 0; i < values.length; i += 1) {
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
    fn.transaction = <T>(cb: (tx: Sql) => Promise<T>) =>
      pg.transaction((tx) => cb(wrapExec(tx)));
    return fn;
  };
  return wrapExec(pg);
}

async function createIsolatedProfilePg(): Promise<{ pg: PGlite; sql: Sql }> {
  const pg = new PGlite();
  const migrationSql = fs.readFileSync(
    path.resolve(process.cwd(), "migrations", "profile", "0001_profile_base.sql"),
    "utf8",
  );
  await pg.exec(migrationSql);
  return { pg, sql: wrapPGliteAsSql(pg) };
}

describe("Hikari Verified Badge System (Exclusive Pererinha & Blue Verified)", () => {
  it("1. Pererinha receives exclusively the metallic amethyst purple presentation (#A855F7) strictly by pererinha_id", () => {
    assert.equal(
      resolveVerifiedPresentation({ userId: PERERINHA_USER_ID, verifiedBlue: false }),
      "pererinha",
    );
    assert.equal(
      resolveVerifiedPresentation({ userId: PERERINHA_USER_ID, verifiedBlue: true }),
      "pererinha",
    );
    // Nickname/email/imposter IDs NEVER receive Pererinha presentation
    assert.equal(
      resolveVerifiedPresentation({ userId: "pererinha", verifiedBlue: false }),
      "none",
    );
    assert.equal(
      resolveVerifiedPresentation({ userId: "pererinha", verifiedBlue: true }),
      "blue",
    );

    const pererinhaSvgHtml = renderToString(
      React.createElement(VerifiedBadge, {
        userId: PERERINHA_USER_ID,
        verifiedBlue: false,
        size: "lg",
      }),
    );
    assert.match(pererinhaSvgHtml, /data-verified-badge="pererinha"/);
    assert.match(pererinhaSvgHtml, /data-verified-animated="true"/);
    assert.match(pererinhaSvgHtml, /#A855F7/i);
    assert.match(pererinhaSvgHtml, /#cbd5e1/i);
    assert.match(pererinhaSvgHtml, /hikari-verified-pererinha-svg/);
    assert.match(pererinhaSvgHtml, /hikari-verified-pererinha-sheen/);
    assert.doesNotMatch(pererinhaSvgHtml, /hikari-verified-blue-sheen/);
    assert.doesNotMatch(pererinhaSvgHtml, /\/assets\/badges\//);
    assert.doesNotMatch(pererinhaSvgHtml, /animate-spin|animate-bounce|animate-pulse/);

    const pererinhaHeaderHtml = renderToString(
      React.createElement(ProfileIdentityHeader, {
        name: "Matheus Pererinha",
        nick: "pererinha",
        bio: "Criador do Hikari Animes.",
        image: null,
        isOwner: false,
        followersCount: 10,
        followingCount: 2,
        favorites: [],
        onOpenFollowers: () => {},
        onOpenFollowing: () => {},
        userId: PERERINHA_USER_ID,
        email: "pererinhapoo@gmail.com",
        verifiedBlue: false,
      }),
    );
    assert.match(pererinhaHeaderHtml, /data-pererinha-identity="true"/);
    assert.match(pererinhaHeaderHtml, /data-pererinha-crown="stationary"/);
    assert.equal(
      (pererinhaHeaderHtml.match(/data-verified-badge="pererinha"/g) ?? []).length,
      1,
    );
    assert.doesNotMatch(pererinhaHeaderHtml, /data-verified-badge="blue"/);
    assert.doesNotMatch(pererinhaHeaderHtml, /\/assets\/badges\//);

    // Imposter named "Pererinha" with email pererinhapoo@gmail.com MUST NOT receive purple badge
    const imposterHeaderHtml = renderToString(
      React.createElement(ProfileIdentityHeader, {
        name: "Pererinha",
        nick: "Pererinha",
        bio: "Tentativa de imitação",
        image: null,
        isOwner: false,
        followersCount: 0,
        followingCount: 0,
        favorites: [],
        onOpenFollowers: () => {},
        onOpenFollowing: () => {},
        userId: "user_imposter_01",
        email: "pererinhapoo@gmail.com",
        verifiedBlue: false,
      }),
    );
    assert.doesNotMatch(imposterHeaderHtml, /data-verified-badge="pererinha"/);
    assert.doesNotMatch(imposterHeaderHtml, /data-verified-badge="blue"/);
  });

  it("2. Selected user receives animated metallic blue verified badge without spin/shake/pulse", () => {
    assert.equal(
      resolveVerifiedPresentation({ userId: "selected_member_1", verifiedBlue: true }),
      "blue",
    );

    const blueSvgHtml = renderToString(
      React.createElement(VerifiedBadge, {
        userId: "selected_member_1",
        verifiedBlue: true,
        size: "lg",
      }),
    );
    assert.match(blueSvgHtml, /data-verified-badge="blue"/);
    assert.match(blueSvgHtml, /data-verified-animated="true"/);
    assert.match(blueSvgHtml, /hikari-badge-slot/);
    assert.match(blueSvgHtml, /hikari-verified-blue-svg/);
    assert.match(blueSvgHtml, /hikari-verified-blue-sheen/);
    assert.match(blueSvgHtml, /#38bdf8/i);
    assert.match(blueSvgHtml, /#0284c7/i);
    assert.doesNotMatch(blueSvgHtml, /#A855F7/i);
    assert.doesNotMatch(blueSvgHtml, /animate-spin|animate-bounce|animate-pulse/);

    const selectedHeaderHtml = renderToString(
      React.createElement(ProfileIdentityHeader, {
        name: "Membro Selecionado",
        nick: "membro_azul",
        bio: "Perfil selecionado",
        image: null,
        isOwner: false,
        followersCount: 5,
        followingCount: 3,
        favorites: [],
        onOpenFollowers: () => {},
        onOpenFollowing: () => {},
        userId: "selected_member_1",
        verifiedBlue: true,
      }),
    );
    assert.equal(
      (selectedHeaderHtml.match(/data-verified-badge="blue"/g) ?? []).length,
      1,
    );
    assert.doesNotMatch(selectedHeaderHtml, /data-verified-badge="pererinha"/);
  });

  it("3. Non-selected user receives no verified badge (even if legacy isVerified=true)", async () => {
    assert.equal(
      resolveVerifiedPresentation({ userId: "regular_member_1", verifiedBlue: false }),
      "none",
    );
    assert.equal(
      resolveVerifiedPresentation({ userId: "regular_member_1", verifiedBlue: null }),
      "none",
    );

    const emptyVerifiedHtml = renderToString(
      React.createElement(VerifiedBadge, {
        userId: "regular_member_1",
        verifiedBlue: false,
        size: "lg",
      }),
    );
    assert.equal(emptyVerifiedHtml, "");

    const regularHeaderHtml = renderToString(
      React.createElement(ProfileIdentityHeader, {
        name: "Membro Comum",
        nick: "membro_comum",
        bio: "Sem verificado",
        image: null,
        isOwner: false,
        followersCount: 1,
        followingCount: 1,
        favorites: [],
        onOpenFollowers: () => {},
        onOpenFollowing: () => {},
        userId: "regular_member_1",
        isVerified: true,
        verifiedBlue: false,
      }),
    );
    assert.doesNotMatch(regularHeaderHtml, /data-verified-badge/);
    assert.doesNotMatch(regularHeaderHtml, /hikari-verified-blue-sheen/);
    assert.doesNotMatch(regularHeaderHtml, /#A855F7/i);

    const modalElement = React.createElement(ProfileConnectionsModal, {
      isOpen: true,
      activeTab: "followers",
      onTabChange: () => {},
      followers: [
        {
          userId: PERERINHA_USER_ID,
          nick: "pererinha",
          name: "Matheus Pererinha",
          image: null,
          isFollowing: false,
          verifiedBlue: false,
        },
        {
          userId: "selected_member_1",
          nick: "membro_azul",
          name: "Membro Azul",
          image: null,
          isFollowing: false,
          verifiedBlue: true,
        },
        {
          userId: "regular_member_1",
          nick: "membro_comum",
          name: "Membro Comum",
          image: null,
          isFollowing: false,
          verifiedBlue: false,
        },
      ],
      following: [],
      followersCount: 3,
      followingCount: 0,
      loading: false,
      onClose: () => {},
    });
    const rootRoute = createRootRoute({
      component: () => modalElement,
    });
    const router = createRouter({
      routeTree: rootRoute,
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    await router.load();
    const connectionsHtml = renderToString(
      React.createElement(RouterProvider, { router }),
    );
    assert.equal(
      (connectionsHtml.match(/data-verified-badge="pererinha"/g) ?? []).length,
      1,
    );
    assert.equal(
      (connectionsHtml.match(/data-verified-badge="blue"/g) ?? []).length,
      1,
    );
  });

  it("4, 5, 6, 7 & 8. Grants/revokes blue verified via authorized server operation with DB persistence, audit log, idempotency, strict permissions, Pererinha protection, and badge isolation", async () => {
    const sql = await getSql();
    const isolatedProfile = await createIsolatedProfilePg();
    const profileSql = isolatedProfile.sql;
    const adminId = "vb_test_admin_1";
    const targetId = "vb_test_target_1";
    const commonId = "vb_test_common_1";
    const followerId = "vb_test_follower_1";

    // Limpeza prévia
    await sql`delete from "user_follow" where "followerId" in (${targetId}, ${followerId}) or "followingId" in (${targetId}, ${followerId})`;
    await sql`delete from "profile" where "userId" in (${adminId}, ${targetId}, ${commonId}, ${followerId}, ${PERERINHA_USER_ID}, 'pererinha_id')`;
    await sql`delete from "user" where "id" in (${adminId}, ${targetId}, ${commonId}, ${followerId}, ${PERERINHA_USER_ID}, 'pererinha_id')`;
    await sql.query(
      `delete from "admin_settings" where "key" like $1 and "value" like $2`,
      [`${VERIFIED_BLUE_LOG_KEY_PREFIX}%`, `%${targetId}%`],
    );

    await sql`
      insert into "user" ("id", "name", "email", "emailVerified")
      values
        (${adminId}, 'Admin Verifier', 'vb-admin@hikari.test', true),
        (${targetId}, 'Target User', 'vb-target@hikari.test', true),
        (${commonId}, 'Common With Visual Admin', 'vb-common@hikari.test', true),
        (${followerId}, 'Follower User', 'vb-follower@hikari.test', true),
        (${PERERINHA_USER_ID}, 'Matheus Pererinha', 'pererinhapoo@gmail.com', true)
    `;

    await sql`
      insert into "profile" ("userId", "nick", "displayName", "role", "isVerified", "verifiedBlue", "badgeH", "badgeAdmin", "badgeNexus", "accountType")
      values
        (${adminId}, 'vb_admin_user', 'Admin Verifier', 'admin', false, false, false, false, false, 'public'),
        (${targetId}, 'vb_target_user', 'Target User', 'user', false, false, false, false, false, 'public'),
        (${commonId}, 'vb_common_user', 'Common With Visual Admin', 'user', false, false, false, true, false, 'public'),
        (${followerId}, 'vb_follower_user', 'Follower User', 'user', false, false, false, false, false, 'public'),
        (${PERERINHA_USER_ID}, 'pererinha', 'Matheus Pererinha', 'admin', true, false, false, false, false, 'public')
    `;

    await profileSql`
      insert into "profile" ("userId", "nick", "displayName", "isVerified", "verifiedBlue", "badgeH", "badgeAdmin", "badgeNexus", "accountType")
      values
        (${adminId}, 'vb_admin_user', 'Admin Verifier', false, false, false, false, false, 'public'),
        (${targetId}, 'vb_target_user', 'Target User', false, false, false, false, false, 'public'),
        (${commonId}, 'vb_common_user', 'Common With Visual Admin', false, false, false, true, false, 'public'),
        (${followerId}, 'vb_follower_user', 'Follower User', false, false, false, false, false, 'public'),
        (${PERERINHA_USER_ID}, 'pererinha', 'Matheus Pererinha', true, false, false, false, false, 'public')
    `;

    await sql`
      insert into "user_follow" ("followerId", "followingId")
      values (${followerId}, ${targetId}), (${targetId}, ${followerId})
    `;

    try {
      // Snapshot inicial do Pererinha oficial
      const pererinhaBefore = await executeGetProfile(sql, PERERINHA_USER_ID, sql, undefined, profileSql);
      assert.equal(pererinhaBefore.verifiedBlue, false);
      assert.equal(pererinhaBefore.isVerified, true);

      // (6a) Usuário comum (inclusive com badgeAdmin visual = true, mas role = 'user') NÃO pode conceder selo
      await assert.rejects(
        () =>
          executeSetBlueVerified(
            sql,
            { userId: commonId, email: "vb-common@hikari.test" },
            { targetUserId: targetId, enabled: true },
            profileSql,
          ),
        (err: unknown) =>
          err instanceof BlueVerifiedError &&
          err.status === 403 &&
          /Acesso negado/.test(err.message),
      );

      // (6b) Usuário fallback local dev-user NÃO pode conceder selo
      await assert.rejects(
        () =>
          executeSetBlueVerified(
            sql,
            { userId: "dev-user", email: "dev@example.com" },
            { targetUserId: targetId, enabled: true },
            profileSql,
          ),
        (err: unknown) => err instanceof BlueVerifiedError && err.status === 403,
      );

      // (6c) Chamada direta HTTP ao endpoint PATCH /api/admin/users sem sessão autorizada é rejeitada (401/403)
      const unauthRes = await handleAdminUsersPatch(
        new Request("http://localhost:3000/api/admin/users", {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ userId: targetId, verifiedBlue: true }),
        }),
        { assertSameSite: () => {} },
      );
      assert.ok(unauthRes.status === 401 || unauthRes.status === 403);

      // (6d) Mesmo um administrador autorizado NÃO pode alterar/conceder/remover o selo do Pererinha
      await assert.rejects(
        () =>
          executeSetBlueVerified(
            sql,
            { userId: adminId, email: "vb-admin@hikari.test" },
            { targetUserId: PERERINHA_USER_ID, enabled: true },
            profileSql,
          ),
        (err: unknown) =>
          err instanceof BlueVerifiedError &&
          err.status === 403 &&
          /Pererinha/i.test(err.message),
      );
      await assert.rejects(
        () =>
          executeSetBlueVerified(
            sql,
            { userId: adminId, email: "vb-admin@hikari.test" },
            { targetUserId: PERERINHA_USER_ID, enabled: false },
            profileSql,
          ),
        (err: unknown) => err instanceof BlueVerifiedError && err.status === 403,
      );

      // (7a) Conceder H e HIKARI NEXUS ao usuário alvo antes para provar preservação
      await executeSetUserBadge(
        sql,
        { userId: adminId },
        { targetUserId: targetId, badge: "H", enabled: true },
        profileSql,
      );
      await executeSetUserBadge(
        sql,
        { userId: adminId },
        { targetUserId: targetId, badge: "NEXUS", enabled: true },
        profileSql,
      );

      // (4 & 5) Administrador autorizado concede selo azul ao usuário selecionado
      const grantRes = await executeSetBlueVerified(
        sql,
        { userId: adminId, email: "vb-admin@hikari.test", name: "Admin Verifier" },
        { targetUserId: targetId, enabled: true },
        profileSql,
      );
      assert.equal(grantRes.ok, true);
      assert.equal(grantRes.verifiedBlue, true);
      assert.equal(grantRes.changed, true);

      // Idempotência: conceder novamente não gera alteração duplicada nem segundo log
      const grantIdempotentRes = await executeSetBlueVerified(
        sql,
        { userId: adminId, email: "vb-admin@hikari.test" },
        { targetUserId: targetId, enabled: true },
        profileSql,
      );
      assert.equal(grantIdempotentRes.ok, true);
      assert.equal(grantIdempotentRes.verifiedBlue, true);
      assert.equal(grantIdempotentRes.changed, false);

      // Persistência nas consultas de perfil, busca, seguidores/seguindo e painel admin
      const ownProfile = await executeGetProfile(sql, targetId, sql, undefined, profileSql);
      assert.equal(ownProfile.verifiedBlue, true);
      const roleRows = await sql<{ role: string }>`
        select "role" from "profile" where "userId" = ${targetId}
      `;
      assert.equal(roleRows[0]?.role, "user");
      // (7b) Selos H, ADMIN, HIKARI NEXUS preservados integralmente
      assert.equal(ownProfile.badgeH, true);
      assert.equal(ownProfile.badgeAdmin, false);
      assert.equal(ownProfile.badgeNexus, true);

      const pubProfile = await executeGetPublicProfile(
        sql,
        "vb_target_user",
        null,
        sql,
        profileSql,
      );
      assert.equal(pubProfile.verifiedBlue, true);
      assert.equal(pubProfile.badgeH, true);
      assert.equal(pubProfile.badgeNexus, true);

      const pubBundle = await executeGetPublicProfileBundle(
        sql,
        "vb_target_user",
        null,
        sql,
        profileSql,
      );
      assert.equal(pubBundle.profile.verifiedBlue, true);

      const searchResults = await executeSearchUsers(
        sql,
        null,
        { query: "vb_target_user" },
        sql,
        profileSql,
      );
      const searchedTarget = searchResults.find((u) => u.userId === targetId);
      assert.equal(searchedTarget?.verifiedBlue, true);

      const followersOfFollower = await executeGetPublicProfileFollowers(
        sql,
        followerId,
        null,
        undefined,
        sql,
        profileSql,
      );
      assert.equal(
        followersOfFollower.find((f) => f.userId === targetId)?.verifiedBlue,
        true,
      );

      const followingOfFollower = await executeGetPublicProfileFollowing(
        sql,
        followerId,
        null,
        undefined,
        sql,
        profileSql,
      );
      assert.equal(
        followingOfFollower.find((f) => f.userId === targetId)?.verifiedBlue,
        true,
      );

      const adminListAfterGrant = await queryAdminUsersFromDb(
        sql,
        {
          search: "vb_target_user",
          callerAdminId: adminId,
        },
        profileSql,
      );
      const targetRow = adminListAfterGrant.users.find((u) => u.id === targetId);
      assert.equal(targetRow?.verifiedBlue, true);
      const verifiedCountAfterGrant = adminListAfterGrant.stats.totalVerified;
      assert.ok(verifiedCountAfterGrant >= 2); // Pererinha + target

      // (8) Pererinha oficial permanece completamente intacto
      const pererinhaAfterGrant = await executeGetProfile(
        sql,
        PERERINHA_USER_ID,
        sql,
        undefined,
        profileSql,
      );
      assert.equal(pererinhaAfterGrant.verifiedBlue, false);
      assert.equal(pererinhaAfterGrant.isVerified, true);
      assert.equal(pererinhaAfterGrant.badgeH, pererinhaBefore.badgeH);
      assert.equal(pererinhaAfterGrant.badgeAdmin, pererinhaBefore.badgeAdmin);
      assert.equal(pererinhaAfterGrant.badgeNexus, pererinhaBefore.badgeNexus);

      // (4b) Retirar selo azul
      const revokeRes = await executeSetBlueVerified(
        sql,
        { userId: adminId, email: "vb-admin@hikari.test", name: "Admin Verifier" },
        { targetUserId: targetId, enabled: false },
        profileSql,
      );
      assert.equal(revokeRes.ok, true);
      assert.equal(revokeRes.verifiedBlue, false);
      assert.equal(revokeRes.changed, true);

      const ownProfileAfterRevoke = await executeGetProfile(sql, targetId, sql, undefined, profileSql);
      assert.equal(ownProfileAfterRevoke.verifiedBlue, false);
      assert.equal(ownProfileAfterRevoke.badgeH, true);
      assert.equal(ownProfileAfterRevoke.badgeAdmin, false);
      assert.equal(ownProfileAfterRevoke.badgeNexus, true);

      const adminListAfterRevoke = await queryAdminUsersFromDb(
        sql,
        {
          search: "vb_target_user",
          callerAdminId: adminId,
        },
        profileSql,
      );
      assert.equal(adminListAfterRevoke.stats.totalVerified, verifiedCountAfterGrant - 1);

      // Auditoria gravou exatamente 1 grant e 1 revoke (sem duplicar no idempotente)
      const allLogs = await listVerifiedBlueAuditLogs(sql, 50);
      const targetLogs = allLogs.filter((l) => l.targetUserId === targetId);
      assert.equal(targetLogs.length, 2);
      assert.equal(targetLogs[0]?.action, "revoke");
      assert.equal(targetLogs[1]?.action, "grant");

      // Chaves de auditoria não vazam nas configurações públicas
      const settings = await loadAllSettingsFromDb();
      assert.equal(
        Object.keys(settings).some((k) => k.startsWith(VERIFIED_BLUE_LOG_KEY_PREFIX)),
        false,
      );

      // Fallback SQLSTATE 42703 caso verifiedBlue ainda não exista no PROFILE
      const shouldRejectVerifiedBlue = (queryText: string) =>
        !queryText.includes('false AS "verifiedBlue"') &&
        !queryText.includes('false as "verifiedBlue"') &&
        /"verifiedBlue"/i.test(queryText);
      const pre0054ProfileSql = ((strings: TemplateStringsArray, ...values: unknown[]) => {
        const queryText = strings.join(" ");
        if (shouldRejectVerifiedBlue(queryText)) {
          const err = new Error('column "verifiedBlue" does not exist') as Error & {
            code?: string;
          };
          err.code = "42703";
          return Promise.reject(err);
        }
        return profileSql(strings, ...values);
      }) as unknown as Sql;
      pre0054ProfileSql.query = (queryText: string, params?: unknown[]) => {
        if (shouldRejectVerifiedBlue(queryText)) {
          const err = new Error('column "verifiedBlue" does not exist') as Error & {
            code?: string;
          };
          err.code = "42703";
          return Promise.reject(err);
        }
        return profileSql.query(queryText, params);
      };
      assert.equal(
        isMissingVerifiedBlueColumnError(
          Object.assign(new Error('column p."verifiedBlue" does not exist'), {
            code: "42703",
          }),
        ),
        true,
      );
      const fallbackBundle = await executeGetAccountProfileBundle(
        sql,
        targetId,
        sql,
        undefined,
        pre0054ProfileSql,
      );
      assert.equal(fallbackBundle.profile.verifiedBlue, false);
      assert.equal(fallbackBundle.profile.badgeH, true);
      const fallbackAdminList = await queryAdminUsersFromDb(
        sql,
        {
          search: "vb_target_user",
          callerAdminId: adminId,
        },
        pre0054ProfileSql,
      );
      assert.equal(
        fallbackAdminList.users.find((u) => u.id === targetId)?.verifiedBlue,
        false,
      );
    } finally {
      await isolatedProfile.pg.close();
      await sql`delete from "user_follow" where "followerId" in (${targetId}, ${followerId}) or "followingId" in (${targetId}, ${followerId})`;
      await sql`delete from "profile" where "userId" in (${adminId}, ${targetId}, ${commonId}, ${followerId})`;
      await sql`delete from "user" where "id" in (${adminId}, ${targetId}, ${commonId}, ${followerId})`;
      await sql.query(
        `delete from "admin_settings" where "key" like $1 and "value" like $2`,
        [`${VERIFIED_BLUE_LOG_KEY_PREFIX}%`, `%${targetId}%`],
      );
    }
  });

  it("7 & 9. Preserves H/ADMIN/NEXUS badges CSS & SVG and respects prefers-reduced-motion", () => {
    // UserBadges renderiza exatamente os selos H, ADMIN e HIKARI NEXUS inalterados
    const badgesHtml = renderToString(
      React.createElement(UserBadges, {
        badgeH: true,
        badgeAdmin: true,
        badgeNexus: true,
      }),
    );
    assert.match(badgesHtml, /\/assets\/badges\/h-emblem\.webp/);
    assert.match(badgesHtml, /\/assets\/badges\/admin-diamond\.webp/);
    assert.match(badgesHtml, /\/assets\/badges\/nexus-emblem\.webp/);

    // Perfil com selo azul + H/ADMIN/NEXUS exibe ambos lado a lado sem interferência
    const combinedHeaderHtml = renderToString(
      React.createElement(ProfileIdentityHeader, {
        name: "Membro Completo",
        nick: "membro_completo",
        bio: "Com verificado azul e selos H/ADMIN/NEXUS",
        image: null,
        isOwner: false,
        followersCount: 12,
        followingCount: 8,
        favorites: [],
        onOpenFollowers: () => {},
        onOpenFollowing: () => {},
        userId: "member_with_all",
        verifiedBlue: true,
        badgeH: true,
        badgeAdmin: true,
        badgeNexus: true,
      }),
    );
    assert.equal(
      (combinedHeaderHtml.match(/data-verified-badge="blue"/g) ?? []).length,
      1,
    );
    assert.match(combinedHeaderHtml, /\/assets\/badges\/h-emblem\.webp/);
    assert.match(combinedHeaderHtml, /\/assets\/badges\/admin-diamond\.webp/);
    assert.match(combinedHeaderHtml, /\/assets\/badges\/nexus-emblem\.webp/);

    // Verifica CSS de prefers-reduced-motion para .hikari-verified-blue-sheen sem rotação/shake/escala
    const css = fs.readFileSync(
      path.resolve(process.cwd(), "src/styles.css"),
      "utf8",
    );
    const verifiedCssStart = css.indexOf(
      "HIKARI — SELOS DE VERIFICADO (PERERINHA EXCLUSIVO & AZUL)",
    );
    const verifiedCssEnd = css.indexOf(
      "HIKARI — ANIMAÇÃO DE BORDAS DOS BOTÕES DE SELOS",
    );
    assert.ok(verifiedCssStart !== -1 && verifiedCssEnd > verifiedCssStart);
    const verifiedCssBlock = css.slice(verifiedCssStart, verifiedCssEnd);

    assert.match(verifiedCssBlock, /@keyframes hikariVerifiedBlueSheen/);
    assert.match(verifiedCssBlock, /\.hikari-verified-blue-sheen/);
    assert.match(verifiedCssBlock, /prefers-reduced-motion:\s*reduce/);
    assert.match(verifiedCssBlock, /animation:\s*none\s*!important/);
    assert.doesNotMatch(verifiedCssBlock, /rotate\(|scale\(/);
  });

  it("10. Keeps mobile layout, admin controls, confirmation modal, and non-duplicated badge slots responsive", () => {
    const headerHtml = renderToString(
      React.createElement(ProfileIdentityHeader, {
        name: "Membro Responsivo Com Nome Bem Longo",
        nick: "membro_responsivo",
        bio: "Bio",
        image: null,
        isOwner: false,
        followersCount: 0,
        followingCount: 0,
        favorites: [],
        onOpenFollowers: () => {},
        onOpenFollowing: () => {},
        userId: "responsive_user_1",
        verifiedBlue: true,
      }),
    );
    // Container usa flex-wrap e VerifiedBadge usa classes responsivas sem causar quebra horizontal
    assert.match(headerHtml, /flex flex-wrap items-center gap-2\.5/);
    assert.match(headerHtml, /size-\[22px\] sm:size-6/);

    // Verifica que admin.users.tsx possui controles mobile + desktop + confirmação + proteção ao Pererinha
    const adminUsersSource = fs.readFileSync(
      path.resolve(process.cwd(), "src/routes/admin.users.tsx"),
      "utf8",
    );
    assert.match(adminUsersSource, /AdminUserMobileCard/);
    assert.match(adminUsersSource, /AdminUserDesktopRow/);
    assert.match(adminUsersSource, /verified-blue-confirm-dialog/);
    assert.match(adminUsersSource, /!isOfficialPererinha/);
    assert.match(adminUsersSource, /invalidatePublicProfileCacheByUserId/);
  });

  it("11. Enforces the complete 7-row priority matrix, DB persistence on reload, and single-badge invariant even when verifiedBlue=true on official pererinha", async () => {
    const sql = await getSql();
    const isolatedProfile = await createIsolatedProfilePg();
    const profileSql = isolatedProfile.sql;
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
    await profileSql`
      insert into "profile" ("userId", "nick", "displayName", "bio", "accountType", "isVerified")
      values (${PERERINHA_USER_ID}, 'pererinha', 'Matheus Pererinha', 'Criador do Hikari Animes.', 'public', true)
      on conflict ("userId") do nothing
    `;
    const initialPererinhaRows = await profileSql<{
      verifiedBlue: boolean;
      nick: string | null;
      badgeH: boolean;
      badgeAdmin: boolean;
      badgeNexus: boolean;
    }>`
      SELECT
        COALESCE("verifiedBlue", false) as "verifiedBlue",
        "nick",
        COALESCE("badgeH", false) as "badgeH",
        COALESCE("badgeAdmin", false) as "badgeAdmin",
        COALESCE("badgeNexus", false) as "badgeNexus"
      FROM "profile"
      WHERE "userId" = ${PERERINHA_USER_ID}
      LIMIT 1
    `;
    assert.ok(initialPererinhaRows.length === 1, "Seeded pererinha profile must exist");
    const initialPererinha = initialPererinhaRows[0]!;
    const pererinhaNick = initialPererinha.nick || "pererinha";

    try {
      // Simula cenário em que profile."verifiedBlue" já esteja true para pererinha_id no banco PROFILE
      await profileSql`
        UPDATE "profile"
        SET "verifiedBlue" = true
        WHERE "userId" = ${PERERINHA_USER_ID}
      `;

      // Simula recarregamento completo dos loaders de /account e /profile/$nick
      const accountProfileReload = await executeGetProfile(
        sql,
        PERERINHA_USER_ID,
        sql,
        undefined,
        profileSql,
      );
      const accountBundleReload = await executeGetAccountProfileBundle(
        sql,
        PERERINHA_USER_ID,
        sql,
        undefined,
        profileSql,
      );
      const publicProfileReload = await executeGetPublicProfile(
        sql,
        pererinhaNick,
        null,
        sql,
        profileSql,
      );
      const publicBundleReload = await executeGetPublicProfileBundle(
        sql,
        pererinhaNick,
        null,
        sql,
        profileSql,
      );

      assert.equal(accountProfileReload.userId, PERERINHA_USER_ID);
      assert.equal(accountProfileReload.verifiedBlue, true);
      assert.equal(accountBundleReload.profile.userId, PERERINHA_USER_ID);
      assert.equal(accountBundleReload.profile.verifiedBlue, true);
      assert.equal(publicProfileReload.userId, PERERINHA_USER_ID);
      assert.equal(publicProfileReload.verifiedBlue, true);
      assert.equal(publicBundleReload.profile.userId, PERERINHA_USER_ID);
      assert.equal(publicBundleReload.profile.verifiedBlue, true);

      // Matriz Cenário 1: Pererinha + verifiedBlue=false -> somente roxo (#A855F7)
      const row1Html = renderToString(
        React.createElement(ProfileIdentityHeader, {
          name: "Matheus Pererinha",
          nick: pererinhaNick,
          bio: "Criador do Hikari Animes.",
          image: null,
          isOwner: true,
          followersCount: 10,
          followingCount: 2,
          favorites: [],
          onOpenFollowers: () => {},
          onOpenFollowing: () => {},
          userId: PERERINHA_USER_ID,
          verifiedBlue: false,
        }),
      );
      assert.equal((row1Html.match(/data-verified-badge="pererinha"/g) ?? []).length, 1);
      assert.equal((row1Html.match(/data-verified-badge="blue"/g) ?? []).length, 0);
      assert.match(row1Html, /#A855F7/i);

      // Matriz Cenário 2: Pererinha + verifiedBlue=true (inclusive recarregado de /account e /profile/$nick) -> somente 1 roxo (#A855F7), nunca azul nem duplicado
      for (const loadedProfile of [accountBundleReload.profile, publicBundleReload.profile]) {
        const row2Html = renderToString(
          React.createElement(ProfileIdentityHeader, {
            name: loadedProfile.name || "Matheus Pererinha",
            nick: loadedProfile.nick,
            bio: loadedProfile.bio || "",
            image: loadedProfile.image ?? null,
            isOwner: loadedProfile === accountBundleReload.profile,
            followersCount: loadedProfile.followersCount,
            followingCount: loadedProfile.followingCount,
            favorites:
              "favorites" in loadedProfile && Array.isArray(loadedProfile.favorites)
                ? loadedProfile.favorites
                : [],
            onOpenFollowers: () => {},
            onOpenFollowing: () => {},
            userId: loadedProfile.userId,
            verifiedBlue: loadedProfile.verifiedBlue,
            badgeH: loadedProfile.badgeH,
            badgeAdmin: loadedProfile.badgeAdmin,
            badgeNexus: loadedProfile.badgeNexus,
          }),
        );
        assert.equal((row2Html.match(/data-verified-badge="pererinha"/g) ?? []).length, 1);
        assert.equal((row2Html.match(/data-verified-badge="blue"/g) ?? []).length, 0);
        assert.match(row2Html, /#A855F7/i);
      }

      // Matriz Cenário 3 e 4: Outro usuário com verifiedBlue=true (azul animado) vs verifiedBlue=false (nenhum)
      const row3Html = renderToString(
        React.createElement(ProfileIdentityHeader, {
          name: "Outro Selecionado",
          nick: "outro_azul",
          bio: "",
          image: null,
          isOwner: false,
          followersCount: 0,
          followingCount: 0,
          favorites: [],
          onOpenFollowers: () => {},
          onOpenFollowing: () => {},
          userId: "other_selected_user_99",
          verifiedBlue: true,
        }),
      );
      assert.equal((row3Html.match(/data-verified-badge="blue"/g) ?? []).length, 1);
      assert.equal((row3Html.match(/data-verified-badge="pererinha"/g) ?? []).length, 0);
      assert.match(row3Html, /hikari-verified-blue-sheen/);

      const row4Html = renderToString(
        React.createElement(ProfileIdentityHeader, {
          name: "Outro Comum",
          nick: "outro_comum",
          bio: "",
          image: null,
          isOwner: false,
          followersCount: 0,
          followingCount: 0,
          favorites: [],
          onOpenFollowers: () => {},
          onOpenFollowing: () => {},
          userId: "other_common_user_99",
          verifiedBlue: false,
        }),
      );
      assert.equal((row4Html.match(/data-verified-badge=/g) ?? []).length, 0);

      // Matriz Cenário 5: Pererinha + badge H (com verifiedBlue=false e true) -> roxo + H preservados
      for (const vb of [false, true]) {
        const row5Html = renderToString(
          React.createElement(ProfileIdentityHeader, {
            name: "Matheus Pererinha",
            nick: pererinhaNick,
            bio: "",
            image: null,
            isOwner: true,
            followersCount: 0,
            followingCount: 0,
            favorites: [],
            onOpenFollowers: () => {},
            onOpenFollowing: () => {},
            userId: PERERINHA_USER_ID,
            verifiedBlue: vb,
            badgeH: true,
          }),
        );
        assert.equal((row5Html.match(/data-verified-badge="pererinha"/g) ?? []).length, 1);
        assert.equal((row5Html.match(/data-verified-badge="blue"/g) ?? []).length, 0);
        assert.match(row5Html, /\/assets\/badges\/h-emblem\.webp/);
      }

      // Matriz Cenário 6: Pererinha + badge ADMIN (com verifiedBlue=false e true) -> roxo + ADMIN preservados
      for (const vb of [false, true]) {
        const row6Html = renderToString(
          React.createElement(ProfileIdentityHeader, {
            name: "Matheus Pererinha",
            nick: pererinhaNick,
            bio: "",
            image: null,
            isOwner: true,
            followersCount: 0,
            followingCount: 0,
            favorites: [],
            onOpenFollowers: () => {},
            onOpenFollowing: () => {},
            userId: PERERINHA_USER_ID,
            verifiedBlue: vb,
            badgeAdmin: true,
          }),
        );
        assert.equal((row6Html.match(/data-verified-badge="pererinha"/g) ?? []).length, 1);
        assert.equal((row6Html.match(/data-verified-badge="blue"/g) ?? []).length, 0);
        assert.match(row6Html, /\/assets\/badges\/admin-diamond\.webp/);
      }

      // Matriz Cenário 7: Outro usuário + HIKARI NEXUS + verifiedBlue=true -> azul animado + NEXUS preservados
      const row7Html = renderToString(
        React.createElement(ProfileIdentityHeader, {
          name: "Membro Nexus",
          nick: "membro_nexus",
          bio: "",
          image: null,
          isOwner: false,
          followersCount: 0,
          followingCount: 0,
          favorites: [],
          onOpenFollowers: () => {},
          onOpenFollowing: () => {},
          userId: "nexus_member_01",
          verifiedBlue: true,
          badgeNexus: true,
        }),
      );
      assert.equal((row7Html.match(/data-verified-badge="blue"/g) ?? []).length, 1);
      assert.equal((row7Html.match(/data-verified-badge="pererinha"/g) ?? []).length, 0);
      assert.match(row7Html, /\/assets\/badges\/nexus-emblem\.webp/);

      // Guarda contra falso positivo por nick/e-mail/verifiedBlue em conta distinta de pererinha_id
      assert.equal(
        resolveVerifiedPresentation({ userId: "other_account_uuid", verifiedBlue: false }),
        "none",
      );
      assert.equal(
        resolveVerifiedPresentation({ userId: "other_account_uuid", verifiedBlue: true }),
        "blue",
      );
      const imposterBlueHeaderHtml = renderToString(
        React.createElement(ProfileIdentityHeader, {
          name: "Pererinha",
          nick: "pererinha",
          bio: "",
          image: null,
          isOwner: true,
          followersCount: 0,
          followingCount: 0,
          favorites: [],
          onOpenFollowers: () => {},
          onOpenFollowing: () => {},
          userId: "other_account_uuid",
          email: "pererinhapoo@gmail.com",
          verifiedBlue: true,
        }),
      );
      assert.equal((imposterBlueHeaderHtml.match(/data-verified-badge="pererinha"/g) ?? []).length, 0);
      assert.equal((imposterBlueHeaderHtml.match(/data-verified-badge="blue"/g) ?? []).length, 1);

      // Garante ligação explícita nas rotas /account e /profile/$nick
      const accountRouteSource = fs.readFileSync(
        path.resolve(process.cwd(), "src/routes/account.tsx"),
        "utf8",
      );
      assert.match(accountRouteSource, /verifiedBlue=\{Boolean\(profile\?\.verifiedBlue\)\}/);
      assert.match(
        accountRouteSource,
        /userId=\{resolveAccountIdentityUserId\(user\?\.id,\s*profile\?\.userId\)\}/,
      );

      const publicRouteSource = fs.readFileSync(
        path.resolve(process.cwd(), "src/routes/profile.$nick.tsx"),
        "utf8",
      );
      assert.match(publicRouteSource, /verifiedBlue=\{Boolean\(profile\.verifiedBlue\)\}/);
      assert.match(publicRouteSource, /userId=\{profile\.userId\}/);
    } finally {
      await isolatedProfile.pg.close();
    }
  });
});

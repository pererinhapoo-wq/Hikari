/**
 * Teste unitário isolado (100% em memória, sem conexão de banco ou execução de SQL real)
 * validando a Correção 3 — Respeitar a configuração "Permitir novos seguidores" (`allowFollowers`).
 *
 * Cobre:
 * 1. `hydrateProfilesFromCore` propagando `allowFollowers` (true / false / default true)
 * 2. `executeGetProfileFollowers`, `executeGetProfileFollowing`,
 *    `executeGetPublicProfileFollowers` e `executeGetPublicProfileFollowing`
 * 3. `ProfileConnectionsModal` via SSR (`renderToStaticMarkup`):
 *    - allowFollowers = true -> exibe "Seguir" e "Seguir de volta"
 *    - allowFollowers = false -> oculta "Seguir" e "Seguir de volta"
 *    - allowFollowers = false + isFollowing = true -> preserva "Seguindo"
 *    - allowFollowers = false + hasPendingRequest = true -> preserva "Solicitado"
 *    - dono na aba followers + allowFollowers = false -> oculta "Seguir de volta" e preserva botão remover seguidor
 * 4. `executeGetNotifications` propagando `actorAllowFollowers` (true / false) sem query extra
 * 5. `NotificationItemCard` via SSR (`renderToStaticMarkup`):
 *    - new_follower com actorAllowFollowers = true -> exibe "Seguir de volta"
 *    - new_follower com actorAllowFollowers = false -> oculta "Seguir de volta"
 *    - new_follower com actorAllowFollowers = false + isFollowingActor = true -> preserva "Seguindo"
 *    - new_follower com actorAllowFollowers = false + hasPendingFollowRequestToActor = true -> preserva "Solicitado"
 * 6. Backend `socialFollowUser` lançando `SocialForbiddenError` (403, `FOLLOWERS_DISABLED`) quando `allowFollowers = false`
 * 7. Verificações estáticas:
 *    - `profile-follow-http.server.ts` retorna `code: error.code` em erros `SocialMutationError`
 *    - `src/routes/profile.$nick.tsx` oculta botão de seguir no header e no bloco privado quando `allowFollowers === false`, preservando "Seguindo" / "Solicitado" e exibindo texto discreto
 *    - `src/routes/profile.$nick.tsx`, `src/routes/account.tsx` e `NotificationItemCard` tratam `FOLLOWERS_DISABLED` com invalidação direcionada de cache e feedback ao usuário
 *    - `socialAcceptFollowRequest` não foi alterado (apenas documentado)
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  RouterContextProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from "@tanstack/react-router";
import type { Sql } from "@/lib/db";
import { hydrateProfilesFromCore } from "@/lib/social-queries";
import {
  executeGetProfileFollowers,
  executeGetProfileFollowing,
  executeGetPublicProfileFollowers,
  executeGetPublicProfileFollowing,
  type ProfileUser,
} from "@/lib/profile.functions";
import { executeGetNotifications } from "@/lib/notifications.functions";
import {
  SocialForbiddenError,
  socialFollowUser,
} from "@/lib/social-mutations";
import { ProfileConnectionsModal } from "@/components/profile/ProfileConnectionsModal";
import {
  NotificationItemCard,
  type NotificationItem,
} from "@/components/notifications/notification-item-card";

type FakeProfileRow = {
  userId: string;
  nick: string;
  bio: string;
  favorites: string;
  displayName: string;
  avatarUrl: string | null;
  bannerUrl: string | null;
  accountType: "public" | "private";
  allowFollowers: boolean;
  privacyLists: "public" | "followers" | "private";
  privacyFavorites: "public" | "followers" | "private";
  privacyHistory: "public" | "followers" | "private";
  privacyComments: "public" | "followers" | "private";
  privacyFollowers: "public" | "followers" | "private";
  isVerified: boolean;
  verifiedBlue: boolean;
  badgeH: boolean;
  badgeAdmin: boolean;
  badgeNexus: boolean;
  createdAt: string;
};

type FakeUserRow = {
  id: string;
  name: string;
  email: string;
  image: string | null;
  createdAt: string;
};

type FakeNotificationRow = {
  id: string;
  userId: string;
  type: string;
  message: string;
  read: boolean;
  createdAt: string;
  actorId: string | null;
  commentId: string | null;
  animeId: string | null;
  episodeId: string | null;
};

type MockState = {
  users: FakeUserRow[];
  profiles: FakeProfileRow[];
  follows: Array<{ followerId: string; followingId: string }>;
  pendingRequests: Array<{ requesterId: string; targetId: string }>;
  blocks: Array<{ blockerId: string; blockedId: string }>;
  notifications: FakeNotificationRow[];
  profileLookupCalls: number;
};

function makeSqlTag(
  handler: (sqlText: string, values: unknown[]) => unknown[] | Promise<unknown[]>,
  withBegin = false,
): Sql {
  const tag = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const sqlText = strings.join("?").replace(/\s+/g, " ").trim().toLowerCase();
    return Promise.resolve(handler(sqlText, values));
  };
  const extra: Record<string, unknown> = {
    query: (sqlText: string, params: unknown[] = []) => {
      const normalized = String(sqlText).replace(/\s+/g, " ").trim().toLowerCase();
      return Promise.resolve(handler(normalized, params));
    },
  };
  if (withBegin) {
    extra.transaction = async () => {
      throw new Error("Unexpected social transaction in forbidden test");
    };
  }
  return Object.assign(tag, extra) as unknown as Sql;
}

function createMocks(state: MockState) {
  const coreSql = makeSqlTag((sqlText, values) => {
    if (sqlText.includes('from "user"') && sqlText.includes('where u."id" = any(')) {
      const ids = Array.isArray(values[0]) ? (values[0] as string[]) : [];
      return state.users
        .filter((u) => ids.includes(u.id))
        .map((u) => ({ userId: u.id, id: u.id, name: u.name, image: u.image }));
    }

    if (sqlText.includes('from "user"') && sqlText.includes('where "id" =')) {
      const targetId = String(values[0] ?? "");
      const secondId = values.length > 1 ? String(values[1] ?? "") : "";
      return state.users
        .filter((u) => u.id === targetId || (secondId && u.id === secondId))
        .map((u) => ({ id: u.id, name: u.name, email: u.email, image: u.image }));
    }

    if (sqlText.includes('from "user_block"') && sqlText.includes('as "otherid"')) {
      const targetId = String(values[0] ?? "");
      const rows: Array<{ otherId: string }> = [];
      for (const b of state.blocks) {
        if (b.blockerId === targetId) rows.push({ otherId: b.blockedId });
        if (b.blockedId === targetId) rows.push({ otherId: b.blockerId });
      }
      return rows;
    }

    if (sqlText.includes('from "user_block"') && sqlText.includes('any(')) {
      const ids = Array.isArray(values[0]) ? (values[0] as string[]) : [];
      return state.blocks.filter(
        (b) => ids.includes(b.blockerId) || ids.includes(b.blockedId),
      );
    }

    if (sqlText.includes('as "isblockedbyowner"') && sqlText.includes('from "user_block"')) {
      const ownerId = String(values[0] ?? "");
      const viewerId = String(values[1] ?? "");
      return [
        {
          isBlockedByOwner: state.blocks.some(
            (b) => b.blockerId === ownerId && b.blockedId === viewerId,
          ),
          isBlockedByViewer: state.blocks.some(
            (b) => b.blockerId === viewerId && b.blockedId === ownerId,
          ),
        },
      ];
    }

    if (sqlText.includes('from "notification" n') && sqlText.includes('left join "user" u')) {
      const ids = Array.isArray(values[0]) ? (values[0] as string[]) : [];
      return state.notifications
        .filter((n) => ids.includes(n.id))
        .map((n) => {
          const actor = n.actorId ? state.users.find((u) => u.id === n.actorId) : null;
          return {
            id: n.id,
            type: n.type,
            message: n.message,
            read: n.read,
            createdAt: n.createdAt,
            actorId: n.actorId,
            userActorName: actor?.name ?? null,
            userActorImage: actor?.image ?? null,
            commentId: n.commentId,
            animeId: n.animeId,
            episodeId: n.episodeId,
          };
        });
    }

    if (sqlText.includes('from "notification" n') && sqlText.includes('n."read" = false')) {
      const userId = String(values[0] ?? "");
      return state.notifications
        .filter((n) => n.userId === userId && !n.read)
        .map((n) => ({
          id: n.id,
          type: n.type,
          read: n.read,
          commentId: n.commentId,
        }));
    }

    if (sqlText.includes('from "notification" n')) {
      const userId = String(values[0] ?? "");
      const filter = String(values[1] ?? "all");
      return state.notifications
        .filter((n) => n.userId === userId && (filter === "all" || !n.read))
        .map((n) => ({
          id: n.id,
          type: n.type,
          read: n.read,
          commentId: n.commentId,
        }));
    }

    return [];
  });

  const profileSql = makeSqlTag((sqlText, values) => {
    state.profileLookupCalls += 1;
    if (sqlText.includes('from "profile"') && sqlText.includes('any(')) {
      const ids = Array.isArray(values[0]) ? (values[0] as string[]) : [];
      return state.profiles.filter((p) => ids.includes(p.userId));
    }
    if (sqlText.includes('from "profile"') && sqlText.includes('where "userid" =')) {
      const id = String(values[0] ?? "");
      const p = state.profiles.find((row) => row.userId === id);
      return p ? [p] : [];
    }
    return [];
  });

  const socialSql = makeSqlTag((sqlText, values) => {
    if (sqlText.includes('count(*)') && sqlText.includes('where "followingid" =')) {
      const targetId = String(values[0] ?? "");
      const blocked = Array.isArray(values[1]) ? (values[1] as string[]) : [];
      const count = state.follows.filter(
        (f) => f.followingId === targetId && !blocked.includes(f.followerId),
      ).length;
      return [{ count }];
    }

    if (sqlText.includes('count(*)') && sqlText.includes('where "followerid" =')) {
      const targetId = String(values[0] ?? "");
      const blocked = Array.isArray(values[1]) ? (values[1] as string[]) : [];
      const count = state.follows.filter(
        (f) => f.followerId === targetId && !blocked.includes(f.followingId),
      ).length;
      return [{ count }];
    }

    if (sqlText.includes('select "followerid"') && sqlText.includes('where "followingid" =')) {
      const targetId = String(values[0] ?? "");
      const blocked = Array.isArray(values[1]) ? (values[1] as string[]) : [];
      return state.follows
        .filter((f) => f.followingId === targetId && !blocked.includes(f.followerId))
        .map((f) => ({ followerId: f.followerId }));
    }

    if (sqlText.includes('select "followingid"') && sqlText.includes('where "followerid" =')) {
      const targetId = String(values[0] ?? "");
      const blocked = Array.isArray(values[1]) ? (values[1] as string[]) : [];
      return state.follows
        .filter((f) => f.followerId === targetId && !blocked.includes(f.followingId))
        .map((f) => ({ followingId: f.followingId }));
    }

    if (sqlText.includes('select "followingid"') && sqlText.includes('where "followerid" =') === false && sqlText.includes('from "user_follow"')) {
      // fallback
      return [];
    }

    if (sqlText.includes('from "user_follow"') && sqlText.includes('any(')) {
      const userId = String(values[0] ?? "");
      const ids = Array.isArray(values[1]) ? (values[1] as string[]) : [];
      if (sqlText.includes('select "followingid"')) {
        return state.follows
          .filter((f) => f.followerId === userId && ids.includes(f.followingId))
          .map((f) => ({ followingId: f.followingId }));
      }
      if (sqlText.includes('select "followerid"')) {
        return state.follows
          .filter((f) => f.followingId === userId && ids.includes(f.followerId))
          .map((f) => ({ followerId: f.followerId }));
      }
    }

    if (sqlText.includes('from "user_follow_request"') && sqlText.includes('any(')) {
      const requesterId = String(values[0] ?? "");
      const ids = Array.isArray(values[1]) ? (values[1] as string[]) : [];
      return state.pendingRequests
        .filter((r) => r.requesterId === requesterId && ids.includes(r.targetId))
        .map((r) => ({ targetId: r.targetId }));
    }

    if (sqlText.includes('from "user_follow"') && sqlText.includes('limit 1')) {
      const followerId = String(values[0] ?? "");
      const followingId = String(values[1] ?? "");
      const hit = state.follows.some(
        (f) => f.followerId === followerId && f.followingId === followingId,
      );
      return hit ? [{ ok: 1 }] : [];
    }

    return [];
  }, true);

  const commentsSql = makeSqlTag(() => []);

  return { coreSql, profileSql, socialSql, commentsSql };
}

function makeProfile(overrides: Partial<FakeProfileRow> & { userId: string; nick: string }): FakeProfileRow {
  return {
    bio: "Bio",
    favorites: "",
    displayName: overrides.nick,
    avatarUrl: null,
    bannerUrl: null,
    accountType: "public",
    allowFollowers: true,
    privacyLists: "public",
    privacyFavorites: "public",
    privacyHistory: "public",
    privacyComments: "public",
    privacyFollowers: "public",
    isVerified: false,
    verifiedBlue: false,
    badgeH: false,
    badgeAdmin: false,
    badgeNexus: false,
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function createTestRouter() {
  const rootRoute = createRootRoute();
  return createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
}

async function run() {
  const baseState: MockState = {
    users: [
      { id: "owner", name: "Owner", email: "o@example.com", image: null, createdAt: "2026-01-01T00:00:00.000Z" },
      { id: "viewer", name: "Viewer", email: "v@example.com", image: null, createdAt: "2026-01-01T00:00:00.000Z" },
      { id: "openUser", name: "Open User", email: "open@example.com", image: null, createdAt: "2026-01-01T00:00:00.000Z" },
      { id: "closedUser", name: "Closed User", email: "closed@example.com", image: null, createdAt: "2026-01-01T00:00:00.000Z" },
      { id: "pendingUser", name: "Pending User", email: "pending@example.com", image: null, createdAt: "2026-01-01T00:00:00.000Z" },
    ],
    profiles: [
      makeProfile({ userId: "owner", nick: "owner", allowFollowers: true }),
      makeProfile({ userId: "viewer", nick: "viewer", allowFollowers: true }),
      makeProfile({ userId: "openUser", nick: "open_user", allowFollowers: true }),
      makeProfile({ userId: "closedUser", nick: "closed_user", allowFollowers: false }),
      makeProfile({ userId: "pendingUser", nick: "pending_user", accountType: "private", allowFollowers: false }),
    ],
    follows: [
      { followerId: "openUser", followingId: "owner" },
      { followerId: "closedUser", followingId: "owner" },
      { followerId: "owner", followingId: "openUser" },
      { followerId: "owner", followingId: "closedUser" },
    ],
    pendingRequests: [{ requesterId: "viewer", targetId: "pendingUser" }],
    blocks: [],
    notifications: [
      {
        id: "n-open",
        userId: "owner",
        type: "new_follower",
        message: "open_user começou a seguir você",
        read: false,
        createdAt: "2026-12-01T10:00:00.000Z",
        actorId: "openUser",
        commentId: null,
        animeId: null,
        episodeId: null,
      },
      {
        id: "n-closed",
        userId: "owner",
        type: "new_follower",
        message: "closed_user começou a seguir você",
        read: false,
        createdAt: "2026-12-01T11:00:00.000Z",
        actorId: "closedUser",
        commentId: null,
        animeId: null,
        episodeId: null,
      },
    ],
    profileLookupCalls: 0,
  };

  // 1. hydrateProfilesFromCore
  {
    const { coreSql, profileSql } = createMocks(baseState);
    const hydrated = await hydrateProfilesFromCore(
      coreSql,
      ["openUser", "closedUser"],
      profileSql,
    );
    assert.equal(hydrated.get("openUser")?.allowFollowers, true);
    assert.equal(hydrated.get("closedUser")?.allowFollowers, false);
    console.log("✓ 1. hydrateProfilesFromCore propaga allowFollowers corretamente.");
  }

  // 2. Loaders de conexões (conta própria e públicas)
  {
    const { coreSql, profileSql, socialSql } = createMocks(baseState);
    const [myFollowers, myFollowing, pubFollowers, pubFollowing] = await Promise.all([
      executeGetProfileFollowers(coreSql, "owner", { page: 1, limit: 20 }, socialSql, profileSql),
      executeGetProfileFollowing(coreSql, "owner", { page: 1, limit: 20 }, socialSql, profileSql),
      executeGetPublicProfileFollowers(coreSql, "owner", "viewer", { page: 1, limit: 20 }, socialSql, profileSql),
      executeGetPublicProfileFollowing(coreSql, "owner", "viewer", { page: 1, limit: 20 }, socialSql, profileSql),
    ]);

    for (const [label, res] of [
      ["executeGetProfileFollowers", myFollowers],
      ["executeGetProfileFollowing", myFollowing],
      ["executeGetPublicProfileFollowers", pubFollowers],
      ["executeGetPublicProfileFollowing", pubFollowing],
    ] as const) {
      const openItem = res.items.find((i) => i.userId === "openUser");
      const closedItem = res.items.find((i) => i.userId === "closedUser");
      assert.ok(openItem, `${label} deve incluir openUser`);
      assert.ok(closedItem, `${label} deve incluir closedUser`);
      assert.equal(openItem.allowFollowers, true, `${label}: openUser.allowFollowers deve ser true`);
      assert.equal(closedItem.allowFollowers, false, `${label}: closedUser.allowFollowers deve ser false`);
    }
    console.log("✓ 2. Todos os 4 loaders de conexões propagam allowFollowers corretamente.");
  }

  // 3. ProfileConnectionsModal SSR
  {
    const router = createTestRouter();
    const people: ProfileUser[] = [
      {
        userId: "openFollowBack",
        nick: "open_fb",
        name: "Open FB",
        image: null,
        isFollowing: false,
        followsViewer: true,
        allowFollowers: true,
      },
      {
        userId: "closedFollowBack",
        nick: "closed_fb",
        name: "Closed FB",
        image: null,
        isFollowing: false,
        followsViewer: true,
        allowFollowers: false,
      },
      {
        userId: "closedNew",
        nick: "closed_new",
        name: "Closed New",
        image: null,
        isFollowing: false,
        followsViewer: false,
        allowFollowers: false,
      },
      {
        userId: "openNew",
        nick: "open_new",
        name: "Open New",
        image: null,
        isFollowing: false,
        followsViewer: false,
        allowFollowers: true,
      },
      {
        userId: "closedAlreadyFollowing",
        nick: "closed_following",
        name: "Closed Following",
        image: null,
        isFollowing: true,
        followsViewer: false,
        allowFollowers: false,
      },
      {
        userId: "closedPending",
        nick: "closed_pending",
        name: "Closed Pending",
        image: null,
        isFollowing: false,
        hasPendingRequest: true,
        followsViewer: false,
        allowFollowers: false,
      },
    ];

    const visitorHtml = renderToStaticMarkup(
      React.createElement(
        RouterContextProvider,
        { router },
        React.createElement(ProfileConnectionsModal, {
          isOpen: true,
          activeTab: "followers",
          onTabChange: () => {},
          followers: people,
          following: [],
          followersCount: people.length,
          followingCount: 0,
          loading: false,
          onClose: () => {},
          onFollowBack: async () => {},
          currentUserId: "viewer",
          profileOwnerId: "owner",
        }),
      ),
    );

    const segDeVoltaCount = (visitorHtml.match(/Seguir de volta/g) ?? []).length;
    const seguirOnlyCount = (visitorHtml.match(/title="Seguir este membro"/g) ?? []).length;
    assert.equal(segDeVoltaCount, 1, "Apenas open_fb deve exibir Seguir de volta");
    assert.equal(seguirOnlyCount, 1, "Apenas open_new deve exibir Seguir");
    assert.ok(visitorHtml.includes("Seguindo"), "Deve preservar pill Seguindo quando allowFollowers=false");
    assert.ok(visitorHtml.includes("Solicitado"), "Deve preservar pill Solicitado quando allowFollowers=false");

    const ownerHtml = renderToStaticMarkup(
      React.createElement(
        RouterContextProvider,
        { router },
        React.createElement(ProfileConnectionsModal, {
          isOpen: true,
          activeTab: "followers",
          onTabChange: () => {},
          followers: [
            {
              userId: "closedFollowBack",
              nick: "closed_fb",
              name: "Closed FB",
              image: null,
              isFollowing: false,
              followsViewer: true,
              allowFollowers: false,
            },
          ],
          following: [],
          followersCount: 1,
          followingCount: 0,
          loading: false,
          onClose: () => {},
          onFollowBack: async () => {},
          onRemoveFollower: async () => {},
          currentUserId: "owner",
          profileOwnerId: "owner",
        }),
      ),
    );
    assert.ok(!ownerHtml.includes("Seguir de volta"), "Dono não deve ver Seguir de volta quando allowFollowers=false");
    assert.ok(
      ownerHtml.includes('aria-label="Remover seguidor Closed FB"'),
      "Dono deve continuar vendo botão de remover seguidor",
    );
    console.log("✓ 3. ProfileConnectionsModal SSR passou em todos os cenários.");
  }

  // 4. executeGetNotifications propaga actorAllowFollowers sem query extra no PROFILE
  {
    const state: MockState = { ...baseState, profileLookupCalls: 0 };
    const { coreSql, profileSql, socialSql, commentsSql } = createMocks(state);
    const res = await executeGetNotifications(
      coreSql,
      "owner",
      { limit: 20, offset: 0, filter: "all" },
      socialSql,
      commentsSql,
      profileSql,
    );
    const openNotif = res.notifications.find((n) => n.id === "n-open");
    const closedNotif = res.notifications.find((n) => n.id === "n-closed");
    assert.ok(openNotif && closedNotif, "Deve retornar ambas notificações");
    assert.equal(openNotif.actorAllowFollowers, true);
    assert.equal(closedNotif.actorAllowFollowers, false);
    assert.equal(state.profileLookupCalls, 1, "Deve reutilizar a única chamada fetchProfileMapByUserIds existente");
    console.log("✓ 4. executeGetNotifications propaga actorAllowFollowers sem query extra.");
  }

  // 5. NotificationItemCard SSR
  {
    const router = createTestRouter();
    const makeNotif = (overrides: Partial<NotificationItem>): NotificationItem => ({
      id: "n-1",
      type: "new_follower",
      message: "alguém começou a seguir você",
      read: false,
      createdAt: "2026-12-01T10:00:00.000Z",
      actorId: "actor-1",
      actorName: "Actor",
      actorNick: "actor",
      actorImage: null,
      commentId: null,
      animeId: null,
      episodeId: null,
      isFollowingActor: false,
      hasPendingFollowRequestToActor: false,
      actorAllowFollowers: true,
      ...overrides,
    });

    const renderNotif = (notif: NotificationItem) =>
      renderToStaticMarkup(
        React.createElement(
          RouterContextProvider,
          { router },
          React.createElement(NotificationItemCard, {
            notification: notif,
            localAnimes: [],
            onMarkAsRead: () => {},
          }),
        ),
      );

    const openHtml = renderNotif(makeNotif({ actorAllowFollowers: true }));
    assert.ok(openHtml.includes("Seguir de volta"), "Deve exibir Seguir de volta quando actorAllowFollowers=true");

    const closedHtml = renderNotif(makeNotif({ actorAllowFollowers: false }));
    assert.ok(!closedHtml.includes("Seguir de volta"), "Deve ocultar Seguir de volta quando actorAllowFollowers=false");

    const followingHtml = renderNotif(
      makeNotif({ actorAllowFollowers: false, isFollowingActor: true }),
    );
    assert.ok(followingHtml.includes("Seguindo"), "Deve preservar Seguindo quando actorAllowFollowers=false");
    assert.ok(!followingHtml.includes("Seguir de volta"));

    const pendingHtml = renderNotif(
      makeNotif({ actorAllowFollowers: false, hasPendingFollowRequestToActor: true }),
    );
    assert.ok(pendingHtml.includes("Solicitado"), "Deve preservar Solicitado quando actorAllowFollowers=false");
    assert.ok(!pendingHtml.includes("Seguir de volta"));
    console.log("✓ 5. NotificationItemCard SSR passou em todos os cenários.");
  }

  // 6. Backend socialFollowUser bloqueia com 403 FOLLOWERS_DISABLED
  {
    const { coreSql, profileSql, socialSql } = createMocks(baseState);
    let caught: unknown = null;
    try {
      await socialFollowUser({
        viewerId: "viewer",
        targetUserId: "closedUser",
        operationId: "11111111-1111-4111-8111-111111111111",
        coreSqlOverride: coreSql,
        socialSqlOverride: socialSql,
        profileSqlOverride: profileSql,
      });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught instanceof SocialForbiddenError, "Deve lançar SocialForbiddenError");
    assert.equal(caught.statusCode, 403);
    assert.equal(caught.code, "FOLLOWERS_DISABLED");
    console.log("✓ 6. socialFollowUser bloqueia novo follow com 403 FOLLOWERS_DISABLED.");
  }

  // 7. Verificações estáticas dos contratos de UI, HTTP e cache
  {
    const root = process.cwd();
    const followHttpSrc = fs.readFileSync(
      path.join(root, "src/lib/profile-follow-http.server.ts"),
      "utf8",
    );
    assert.ok(
      followHttpSrc.includes("{ error: error.message, code: error.code }"),
      "profile-follow-http.server.ts deve retornar code em SocialMutationError",
    );

    const profileRouteSrc = fs.readFileSync(
      path.join(root, "src/routes/profile.$nick.tsx"),
      "utf8",
    );
    assert.ok(
      profileRouteSrc.includes("!following && !hasPendingRequest && profile?.allowFollowers === false"),
      "headerActions deve ocultar botão de seguir quando allowFollowers === false sem relação/solicitação",
    );
    assert.ok(
      profileRouteSrc.includes("!following && (hasPendingRequest || profile.allowFollowers !== false)"),
      "Bloco de conta privada deve preservar solicitação pendente e ocultar novo follow quando allowFollowers === false",
    );
    assert.ok(
      profileRouteSrc.includes("Este usuário não está aceitando novos seguidores."),
      "Bloco privado deve informar discretamente quando allowFollowers === false",
    );
    assert.ok(
      profileRouteSrc.includes("profile?.allowFollowers,"),
      "useMemo de headerActions deve incluir profile?.allowFollowers nas dependências",
    );
    assert.ok(
      profileRouteSrc.includes('errCode === "FOLLOWERS_DISABLED"'),
      "profile.$nick.tsx deve tratar FOLLOWERS_DISABLED de cache antigo",
    );

    const accountRouteSrc = fs.readFileSync(
      path.join(root, "src/routes/account.tsx"),
      "utf8",
    );
    assert.ok(
      accountRouteSrc.includes('errCode === "FOLLOWERS_DISABLED"'),
      "account.tsx deve tratar FOLLOWERS_DISABLED em handleFollowBack",
    );
    assert.ok(
      accountRouteSrc.includes("invalidatePublicProfileCacheByUserId(targetUserId)"),
      "account.tsx deve invalidar apenas o cache do usuário alvo",
    );

    const notifCardSrc = fs.readFileSync(
      path.join(root, "src/components/notifications/notification-item-card.tsx"),
      "utf8",
    );
    assert.ok(
      notifCardSrc.includes('errData.code === "FOLLOWERS_DISABLED"'),
      "NotificationItemCard deve checar FOLLOWERS_DISABLED na resposta HTTP",
    );
    assert.ok(
      notifCardSrc.includes("toast.error(errMsg ||"),
      "NotificationItemCard deve exibir erro compreensível em vez de falhar silenciosamente",
    );

    const socialMutationsSrc = fs.readFileSync(
      path.join(root, "src/lib/social-mutations.ts"),
      "utf8",
    );
    const acceptFnIdx = socialMutationsSrc.indexOf("export async function socialAcceptFollowRequest");
    const acceptBlock = socialMutationsSrc.slice(acceptFnIdx, acceptFnIdx + 7000);
    assert.ok(
      !acceptBlock.includes("FOLLOWERS_DISABLED"),
      "socialAcceptFollowRequest não deve ser alterado nesta tarefa (apenas documentado)",
    );

    console.log("✓ 7. Verificações estáticas de HTTP, UI, cache direcionado e escopo PASSARAM.");
  }

  console.log("\nTODOS OS TESTES DE CORREÇÃO 3 (allowFollowers) PASSARAM.");
}

run().catch((err) => {
  console.error("FALHA NO TESTE allowFollowers:", err);
  process.exit(1);
});

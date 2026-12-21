/**
 * Teste unitário isolado (100% em memória, sem conexão de banco ou execução de SQL real)
 * validando que `bannerUrl` é retornado publicamente em `executeGetPublicProfile` e
 * `executeGetPublicProfileBundle` para todos os cenários de privacidade e formatos,
 * preservando o isolamento de bio, listas, favoritos, estatísticas, comentários e seguidores.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { Sql } from "@/lib/db";
import {
  executeGetPublicProfile,
  executeGetPublicProfileBundle,
} from "@/lib/profile.functions";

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

type MockState = {
  users: FakeUserRow[];
  profiles: FakeProfileRow[];
  follows: Array<{ followerId: string; followingId: string }>;
  pendingRequests: Array<{ requesterId: string; targetId: string }>;
  blocks: Array<{ blockerId: string; blockedId: string }>;
  commentCountByUserId: Record<string, number>;
  calledQueries: string[];
};

function makeSqlTag(
  handler: (sqlText: string, values: unknown[]) => unknown[] | Promise<unknown[]>,
): Sql {
  const tag = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const sqlText = strings.join("?").replace(/\s+/g, " ").trim().toLowerCase();
    return Promise.resolve(handler(sqlText, values));
  };
  return Object.assign(tag, {
    query: (sqlText: string, params: unknown[] = []) => {
      const normalized = String(sqlText).replace(/\s+/g, " ").trim().toLowerCase();
      return Promise.resolve(handler(normalized, params));
    },
  }) as unknown as Sql;
}

function createMocks(state: MockState) {
  const coreSql = makeSqlTag((sqlText, values) => {
    state.calledQueries.push(`core:${sqlText}`);

    if (sqlText.includes('from "user"') && sqlText.includes('where "id" =')) {
      const id = String(values[0] ?? "");
      const user = state.users.find((u) => u.id === id);
      return user ? [user] : [];
    }

    if (sqlText.includes('as "isblockedbyowner"') && sqlText.includes('from "user_block"')) {
      const ownerId = String(values[0] ?? "");
      const viewerId = String(values[1] ?? "");
      const isBlockedByOwner = state.blocks.some(
        (b) => b.blockerId === ownerId && b.blockedId === viewerId,
      );
      const isBlockedByViewer = state.blocks.some(
        (b) => b.blockerId === viewerId && b.blockedId === ownerId,
      );
      return [{ isBlockedByOwner, isBlockedByViewer }];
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

    if (sqlText.includes('as "vieweremail"') && sqlText.includes('as "viewerrole"')) {
      return [{ viewerEmail: null, viewerRole: "user" }];
    }

    if (sqlText.includes('"user_anime_tracking"') || sqlText.includes('"user_favorite"')) {
      return [];
    }

    return [];
  });

  const profileSql = makeSqlTag((sqlText, values) => {
    state.calledQueries.push(`profile:${sqlText}`);
    if (sqlText.includes('from "profile"') && sqlText.includes('lower("nick") =')) {
      const nick = String(values[0] ?? "").toLowerCase();
      const profile = state.profiles.find((p) => p.nick.toLowerCase() === nick);
      return profile ? [profile] : [];
    }
    if (sqlText.includes('from "profile"') && sqlText.includes('where "userid" =')) {
      const userId = String(values[0] ?? "");
      const profile = state.profiles.find((p) => p.userId === userId);
      return profile ? [profile] : [];
    }
    return [];
  });

  const socialSql = makeSqlTag((sqlText, values) => {
    state.calledQueries.push(`social:${sqlText}`);

    if (sqlText.includes('from "user_follow"') && sqlText.includes('select exists')) {
      const followerId = String(values[0] ?? "");
      const followingId = String(values[1] ?? "");
      return [
        {
          exists: state.follows.some(
            (f) => f.followerId === followerId && f.followingId === followingId,
          ),
        },
      ];
    }

    if (sqlText.includes('from "user_follow_request"') && sqlText.includes('select exists')) {
      const requesterId = String(values[0] ?? "");
      const targetId = String(values[1] ?? "");
      return [
        {
          exists: state.pendingRequests.some(
            (r) => r.requesterId === requesterId && r.targetId === targetId,
          ),
        },
      ];
    }

    if (sqlText.includes('from "user_follow"') && sqlText.includes('count(*)')) {
      const isFollowers = sqlText.includes('where "followingid" =');
      const targetId = String(values[0] ?? "");
      const count = isFollowers
        ? state.follows.filter((f) => f.followingId === targetId).length
        : state.follows.filter((f) => f.followerId === targetId).length;
      return [{ count: String(count) }];
    }

    return [];
  });

  const commentsSql = makeSqlTag((sqlText, values) => {
    state.calledQueries.push(`comments:${sqlText}`);
    if (sqlText.includes('from "comment"') && sqlText.includes('count(*)')) {
      const userId = String(values[0] ?? "");
      return [{ count: String(state.commentCountByUserId[userId] ?? 0) }];
    }
    return [];
  });

  return { coreSql, profileSql, socialSql, commentsSql };
}

function createBaseState(options: {
  accountType: "public" | "private";
  bannerUrl: string | null;
  follows?: Array<{ followerId: string; followingId: string }>;
  pendingRequests?: Array<{ requesterId: string; targetId: string }>;
  blocks?: Array<{ blockerId: string; blockedId: string }>;
}): MockState {
  const createdAt = "2026-01-01T00:00:00.000Z";
  return {
    users: [
      {
        id: "owner-1",
        name: "Alice",
        email: "alice@test.local",
        image: "https://ik.imagekit.io/hikari/profiles/avatars/alice.png",
        createdAt,
      },
      { id: "viewer-stranger", name: "Charlie", email: "c@test.local", image: null, createdAt },
      { id: "viewer-follower", name: "Bob", email: "b@test.local", image: null, createdAt },
      { id: "viewer-requester", name: "Eve", email: "e@test.local", image: null, createdAt },
      { id: "viewer-blocked", name: "Dave", email: "d@test.local", image: null, createdAt },
    ],
    profiles: [
      {
        userId: "owner-1",
        nick: "alice",
        bio: "Bio secreta da Alice",
        favorites: "[]",
        displayName: "Alice",
        avatarUrl: "https://ik.imagekit.io/hikari/profiles/avatars/alice.png",
        bannerUrl: options.bannerUrl,
        accountType: options.accountType,
        allowFollowers: true,
        privacyLists: "private",
        privacyFavorites: "private",
        privacyHistory: "private",
        privacyComments: "private",
        privacyFollowers: "private",
        isVerified: false,
        verifiedBlue: false,
        badgeH: false,
        badgeAdmin: false,
        badgeNexus: false,
        createdAt,
      },
    ],
    follows: options.follows ?? [],
    pendingRequests: options.pendingRequests ?? [],
    blocks: options.blocks ?? [],
    commentCountByUserId: { "owner-1": 5 },
    calledQueries: [],
  };
}

async function runTests() {
  const banners = [
    { label: "JPG", url: "https://ik.imagekit.io/hikari/profiles/banners/banner.jpg" },
    { label: "PNG", url: "https://ik.imagekit.io/hikari/profiles/banners/banner.png" },
    { label: "WebP", url: "https://ik.imagekit.io/hikari/profiles/banners/banner.webp" },
    { label: "GIF", url: "https://ik.imagekit.io/hikari/profiles/banners/banner.gif" },
  ];

  // 1. Conta pública, visitante anônimo (todos os formatos + isolamento de seções privadas)
  for (const { label, url } of banners) {
    const state = createBaseState({ accountType: "public", bannerUrl: url });
    const { coreSql, profileSql, socialSql, commentsSql } = createMocks(state);

    const profile = await executeGetPublicProfile(
      coreSql,
      "alice",
      null,
      socialSql,
      profileSql,
      commentsSql,
    );
    const bundle = await executeGetPublicProfileBundle(
      coreSql,
      "alice",
      null,
      socialSql,
      profileSql,
      commentsSql,
    );

    assert.equal(profile.bannerUrl, url, `Cenário 1 (${label}): executeGetPublicProfile`);
    assert.equal(bundle.profile.bannerUrl, url, `Cenário 1 (${label}): executeGetPublicProfileBundle`);
    assert.equal(bundle.privacy.canViewAccount, true);
    assert.equal(bundle.profile.bio, "Bio secreta da Alice");
    assert.equal(bundle.privacy.canViewLists, false);
    assert.equal(bundle.privacy.canViewFavorites, false);
    assert.equal(bundle.privacy.canViewHistory, false);
    assert.equal(bundle.privacy.canViewComments, false);
    assert.equal(bundle.privacy.canViewFollowers, false);
    assert.equal(bundle.profile.commentCount, 0);
    assert.equal(bundle.profile.followersCount, 0);
    assert.equal(bundle.favoritesGrouped.anime.length, 0);
  }
  console.log("✓ Cenário 1 PASSOU: Conta pública, visitante anônimo (JPG/PNG/WebP/GIF).");

  // 2. Conta privada, visitante anônimo (todos os formatos + isolamento total)
  for (const { label, url } of banners) {
    const state = createBaseState({ accountType: "private", bannerUrl: url });
    const { coreSql, profileSql, socialSql, commentsSql } = createMocks(state);

    const profile = await executeGetPublicProfile(
      coreSql,
      "alice",
      null,
      socialSql,
      profileSql,
      commentsSql,
    );
    const bundle = await executeGetPublicProfileBundle(
      coreSql,
      "alice",
      null,
      socialSql,
      profileSql,
      commentsSql,
    );

    assert.equal(profile.bannerUrl, url, `Cenário 2 (${label}): executeGetPublicProfile`);
    assert.equal(bundle.profile.bannerUrl, url, `Cenário 2 (${label}): executeGetPublicProfileBundle`);
    assert.equal(bundle.privacy.canViewAccount, false);
    assert.equal(bundle.profile.bio, "");
    assert.equal(bundle.privacy.canViewLists, false);
    assert.equal(bundle.privacy.canViewFavorites, false);
    assert.equal(bundle.privacy.canViewHistory, false);
    assert.equal(bundle.privacy.canViewComments, false);
    assert.equal(bundle.privacy.canViewFollowers, false);
    assert.equal(bundle.profile.commentCount, 0);
    assert.equal(bundle.profile.followersCount, 0);
    assert.equal(bundle.profile.followingCount, 0);
    assert.equal(bundle.trackingStats.totalEntries, 0);
    assert.equal(bundle.favoritesGrouped.anime.length, 0);
    assert.equal(
      state.calledQueries.some(
        (q) => q.includes('"user_anime_tracking"') || q.includes('"user_favorite"'),
      ),
      false,
      "Não deve consultar tracking/favoritos para visitante anônimo em conta privada",
    );
  }
  console.log("✓ Cenário 2 PASSOU: Conta privada, visitante anônimo (JPG/PNG/WebP/GIF + isolamento).");

  // 3. Conta privada, visitante autenticado que não segue
  {
    const gifUrl = "https://ik.imagekit.io/hikari/profiles/banners/priv-stranger.gif";
    const state = createBaseState({ accountType: "private", bannerUrl: gifUrl });
    const { coreSql, profileSql, socialSql, commentsSql } = createMocks(state);

    const bundle = await executeGetPublicProfileBundle(
      coreSql,
      "alice",
      "viewer-stranger",
      socialSql,
      profileSql,
      commentsSql,
    );
    assert.equal(bundle.profile.bannerUrl, gifUrl);
    assert.equal(bundle.privacy.canViewAccount, false);
    assert.equal(bundle.profile.isFollowing, false);
    assert.equal(bundle.profile.hasPendingRequest, false);
    assert.equal(bundle.profile.relationStatus, "none");
    assert.equal(bundle.profile.bio, "");
    assert.equal(bundle.trackingStats.totalEntries, 0);
    assert.equal(bundle.favoritesGrouped.anime.length, 0);
    assert.equal(
      state.calledQueries.some(
        (q) => q.includes('"user_anime_tracking"') || q.includes('"user_favorite"'),
      ),
      false,
    );
  }
  console.log("✓ Cenário 3 PASSOU: Conta privada, autenticado não seguidor.");

  // 4. Conta privada, seguidor aprovado
  {
    const webpUrl = "https://ik.imagekit.io/hikari/profiles/banners/priv-follower.webp";
    const state = createBaseState({
      accountType: "private",
      bannerUrl: webpUrl,
      follows: [{ followerId: "viewer-follower", followingId: "owner-1" }],
    });
    const { coreSql, profileSql, socialSql, commentsSql } = createMocks(state);

    const bundle = await executeGetPublicProfileBundle(
      coreSql,
      "alice",
      "viewer-follower",
      socialSql,
      profileSql,
      commentsSql,
    );
    assert.equal(bundle.profile.bannerUrl, webpUrl);
    assert.equal(bundle.privacy.canViewAccount, true);
    assert.equal(bundle.profile.isFollowing, true);
    assert.equal(bundle.profile.relationStatus, "following");
    assert.equal(bundle.profile.bio, "Bio secreta da Alice");
    // Seções privadas continuam protegidas mesmo para seguidor
    assert.equal(bundle.privacy.canViewLists, false);
    assert.equal(bundle.privacy.canViewFavorites, false);
    assert.equal(bundle.privacy.canViewHistory, false);
    assert.equal(bundle.privacy.canViewComments, false);
    assert.equal(bundle.privacy.canViewFollowers, false);
  }
  console.log("✓ Cenário 4 PASSOU: Conta privada, seguidor aprovado.");

  // 5. Conta privada, solicitação pendente
  {
    const pngUrl = "https://ik.imagekit.io/hikari/profiles/banners/priv-pending.png";
    const state = createBaseState({
      accountType: "private",
      bannerUrl: pngUrl,
      pendingRequests: [{ requesterId: "viewer-requester", targetId: "owner-1" }],
    });
    const { coreSql, profileSql, socialSql, commentsSql } = createMocks(state);

    const bundle = await executeGetPublicProfileBundle(
      coreSql,
      "alice",
      "viewer-requester",
      socialSql,
      profileSql,
      commentsSql,
    );
    assert.equal(bundle.profile.bannerUrl, pngUrl);
    assert.equal(bundle.privacy.canViewAccount, false);
    assert.equal(bundle.profile.isFollowing, false);
    assert.equal(bundle.profile.hasPendingRequest, true);
    assert.equal(bundle.profile.relationStatus, "requested");
    assert.equal(bundle.profile.bio, "");
    assert.equal(bundle.trackingStats.totalEntries, 0);
    assert.equal(bundle.favoritesGrouped.anime.length, 0);
    assert.equal(
      state.calledQueries.some(
        (q) => q.includes('"user_anime_tracking"') || q.includes('"user_favorite"'),
      ),
      false,
    );
  }
  console.log("✓ Cenário 5 PASSOU: Conta privada, solicitação pendente.");

  // 6. Conta com visitante bloqueado (pública e privada)
  for (const accountType of ["public", "private"] as const) {
    const jpgUrl = `https://ik.imagekit.io/hikari/profiles/banners/blocked-${accountType}.jpg`;
    const state = createBaseState({
      accountType,
      bannerUrl: jpgUrl,
      blocks: [{ blockerId: "owner-1", blockedId: "viewer-blocked" }],
    });
    const { coreSql, profileSql, socialSql, commentsSql } = createMocks(state);

    const profile = await executeGetPublicProfile(
      coreSql,
      "alice",
      "viewer-blocked",
      socialSql,
      profileSql,
      commentsSql,
    );
    const bundle = await executeGetPublicProfileBundle(
      coreSql,
      "alice",
      "viewer-blocked",
      socialSql,
      profileSql,
      commentsSql,
    );

    assert.equal(profile.bannerUrl, jpgUrl, `Cenário 6 (${accountType}): executeGetPublicProfile`);
    assert.equal(bundle.profile.bannerUrl, jpgUrl, `Cenário 6 (${accountType}): executeGetPublicProfileBundle`);
    assert.equal(bundle.privacy.isBlocked, true);
    assert.equal(bundle.profile.isBlocked, true);
    assert.equal(bundle.profile.isBlockedByTarget, true);
    assert.equal(bundle.profile.bio, "");
    assert.equal(bundle.profile.isFollowing, false);
    assert.equal(bundle.profile.relationStatus, "none");
    assert.equal(bundle.privacy.canViewLists, false);
    assert.equal(bundle.privacy.canViewFavorites, false);
    assert.equal(bundle.privacy.canViewHistory, false);
    assert.equal(bundle.privacy.canViewComments, false);
    assert.equal(bundle.privacy.canViewFollowers, false);
    assert.equal(bundle.profile.commentCount, 0);
    assert.equal(bundle.profile.followersCount, 0);
    assert.equal(bundle.trackingStats.totalEntries, 0);
    assert.equal(bundle.favoritesGrouped.anime.length, 0);
    assert.equal(
      state.calledQueries.some(
        (q) => q.includes('"user_anime_tracking"') || q.includes('"user_favorite"'),
      ),
      false,
      "Não deve consultar tracking/favoritos para visitante bloqueado",
    );
  }
  console.log("✓ Cenário 6 PASSOU: Conta com visitante bloqueado (pública e privada).");

  // 7. Perfil sem banner cadastrado (null)
  for (const accountType of ["public", "private"] as const) {
    const state = createBaseState({ accountType, bannerUrl: null });
    const { coreSql, profileSql, socialSql, commentsSql } = createMocks(state);

    const bundle = await executeGetPublicProfileBundle(
      coreSql,
      "alice",
      null,
      socialSql,
      profileSql,
      commentsSql,
    );
    assert.equal(bundle.profile.bannerUrl, null);
  }
  console.log("✓ Cenário 7 PASSOU: Perfil sem banner cadastrado retorna null.");

  // 8. Confirmação estática: tratamento especial de GIF em ProfileIdentityHeader preservado
  const headerSrc = fs.readFileSync(
    path.resolve(process.cwd(), "src/components/profile/ProfileIdentityHeader.tsx"),
    "utf8",
  );
  assert.ok(
    headerSrc.includes('lower.endsWith(".gif")') &&
      headerSrc.includes('lower.includes(".gif?")') &&
      headerSrc.includes('lower.includes(".gif/")') &&
      headerSrc.includes('lower.includes("format=gif")'),
    "Tratamento especial de GIF em ProfileIdentityHeader deve permanecer intacto",
  );
  console.log("✓ Cenário 8 PASSOU: Tratamento de GIF em ProfileIdentityHeader preservado.");

  console.log("\n=== TODOS OS 8 CENÁRIOS DE BANNER PÚBLICO E ISOLAMENTO DE PRIVACIDADE PASSARAM! ===");
}

runTests().catch((err) => {
  console.error("ERRO NOS TESTES DE BANNER PÚBLICO:", err);
  process.exit(1);
});

/**
 * Testes unitários isolados em memória (ZERO conexão de banco ou execução de SQL real)
 * para validar a matriz de privacidade de Listas de Animes (`privacyLists`).
 *
 * Verifica:
 * 1. Três níveis: "public", "followers", "private"
 * 2. Visitantes: anônimo, não seguidor, seguidor aprovado, proprietário
 * 3. Contas bloqueadas (bloqueio prevalece mesmo sobre privacyLists = "public")
 * 4. executeGetPublicProfileBundle
 * 5. executeGetPublicTrackingStatsSummary
 * 6. executeGetPublicAnimeTracking
 * 7. executeGetPublicAnimeTrackingPaginated
 * 8. executeGetUserActivities (branch tracking_added, countQuery e metadata.status)
 * 9. Proteção de rota ?status=... e contador do ProfileNavRail (verificação estática)
 * 10. Ocultação de ProfileAnimeStats no ProfileOverviewSpace via SSR (renderToStaticMarkup)
 * 11. Preservação de permissões independentes de favoritos e outras atividades
 * 12. Confirmação de que o banner continua público (Problema 1 intacto)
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
import {
  executeGetPublicProfileBundle,
  executeGetUserActivities,
} from "@/lib/profile.functions";
import {
  executeGetPublicAnimeTracking,
  executeGetPublicAnimeTrackingPaginated,
  executeGetPublicTrackingStatsSummary,
} from "@/lib/profile-tracking.functions";
import { ProfileOverviewSpace } from "@/components/profile/ProfileOverviewSpace";
import type { ProfileFavoritesGrouped } from "@/types/favorite";
import type { AnimeTrackingStatsSummary } from "@/types/profile-tracking";

const EMPTY_FAVORITES_GROUPED: ProfileFavoritesGrouped = {
  anime: [],
  character: [],
  studio: [],
  company: [],
  person: [],
};

type PrivacyLevel = "public" | "followers" | "private";

type MockProfile = {
  userId: string;
  nick: string;
  bio: string;
  favorites: string;
  displayName: string;
  avatarUrl: string | null;
  bannerUrl: string | null;
  accountType: "public" | "private";
  allowFollowers: boolean;
  privacyLists: PrivacyLevel;
  privacyFavorites: PrivacyLevel;
  privacyHistory: PrivacyLevel;
  privacyComments: PrivacyLevel;
  privacyFollowers: PrivacyLevel;
  isVerified: boolean;
  verifiedBlue: boolean;
  badgeH: boolean;
  badgeAdmin: boolean;
  badgeNexus: boolean;
  createdAt: string;
};

type ExecutedCall = {
  db: "core" | "profile" | "social" | "comments";
  sql: string;
  params: unknown[];
};

const SAMPLE_BANNER = "https://ik.imagekit.io/hikari/profiles/banners/banner.gif";
const SAMPLE_TRACKING_ROWS = [
  {
    userId: "owner-1",
    animeId: "anime-1",
    status: "watching",
    score: 9,
    episodesWatched: 12,
    animeSnapshot: JSON.stringify({ title: "Frieren", cover: "https://example.com/c.jpg" }),
    startedAt: null,
    completedAt: null,
    createdAt: "2026-01-02T00:00:00.000Z",
    updatedAt: "2026-01-03T00:00:00.000Z",
    catalogId: "anime-1",
    catalogArchivedAt: null,
    catalogTitle: "Frieren",
    catalogAnilistId: 154587,
    catalogMalId: 52991,
    catalogKitsuId: null,
    catalogTitleRomaji: "Sousou no Frieren",
    catalogTitleEnglish: "Frieren",
    catalogTitleNative: "葬送のフリーレン",
    catalogCover: "https://example.com/c.jpg",
    catalogBanner: null,
    catalogFormat: "TV",
    catalogYear: 2023,
    catalogEpisodesCount: 28,
    catalogStatus: "FINISHED",
    catalogDuplicateOfId: null,
  },
  {
    userId: "owner-1",
    animeId: "anime-2",
    status: "completed",
    score: 10,
    episodesWatched: 24,
    animeSnapshot: JSON.stringify({ title: "Steins;Gate", cover: "https://example.com/sg.jpg" }),
    startedAt: null,
    completedAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-04T00:00:00.000Z",
    catalogId: "anime-2",
    catalogArchivedAt: null,
    catalogTitle: "Steins;Gate",
    catalogAnilistId: 9253,
    catalogMalId: 9253,
    catalogKitsuId: null,
    catalogTitleRomaji: "Steins;Gate",
    catalogTitleEnglish: "Steins;Gate",
    catalogTitleNative: "シュタインズ・ゲート",
    catalogCover: "https://example.com/sg.jpg",
    catalogBanner: null,
    catalogFormat: "TV",
    catalogYear: 2011,
    catalogEpisodesCount: 24,
    catalogStatus: "FINISHED",
    catalogDuplicateOfId: null,
  },
];

function makeSqlTag(
  db: ExecutedCall["db"],
  calls: ExecutedCall[],
  handler: (sqlText: string, params: unknown[]) => unknown[] | Promise<unknown[]>,
): Sql {
  const tag = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const sqlText = strings.join("?").replace(/\s+/g, " ").trim();
    calls.push({ db, sql: sqlText, params: values });
    return Promise.resolve(handler(sqlText.toLowerCase(), values));
  };
  return Object.assign(tag, {
    query: (sqlText: string, params: unknown[] = []) => {
      const normalized = String(sqlText).replace(/\s+/g, " ").trim();
      calls.push({ db, sql: normalized, params });
      return Promise.resolve(handler(normalized.toLowerCase(), params));
    },
  }) as unknown as Sql;
}

function createMocks(options: {
  privacyLists: PrivacyLevel;
  privacyFavorites?: PrivacyLevel;
  privacyHistory?: PrivacyLevel;
  accountType?: "public" | "private";
  follows?: Array<{ followerId: string; followingId: string }>;
  blocks?: Array<{ blockerId: string; blockedId: string }>;
}) {
  const createdAt = "2026-01-01T00:00:00.000Z";
  const calls: ExecutedCall[] = [];
  const follows = options.follows ?? [{ followerId: "follower-1", followingId: "owner-1" }];
  const blocks = options.blocks ?? [];
  const profile: MockProfile = {
    userId: "owner-1",
    nick: "alice",
    bio: "Bio da Alice",
    favorites: "[]",
    displayName: "Alice",
    avatarUrl: "https://example.com/a.png",
    bannerUrl: SAMPLE_BANNER,
    accountType: options.accountType ?? "public",
    allowFollowers: true,
    privacyLists: options.privacyLists,
    privacyFavorites: options.privacyFavorites ?? "public",
    privacyHistory: options.privacyHistory ?? "public",
    privacyComments: "public",
    privacyFollowers: "public",
    isVerified: false,
    verifiedBlue: false,
    badgeH: false,
    badgeAdmin: false,
    badgeNexus: false,
    createdAt,
  };

  const users = [
    { id: "owner-1", name: "Alice", email: "alice@test.local", image: null, createdAt },
    { id: "stranger-1", name: "Charlie", email: "c@test.local", image: null, createdAt },
    { id: "follower-1", name: "Bob", email: "b@test.local", image: null, createdAt },
    { id: "blocked-1", name: "Dave", email: "d@test.local", image: null, createdAt },
  ];

  const coreSql = makeSqlTag("core", calls, (sqlText, params) => {
    if (sqlText.includes('from "user"') && sqlText.includes('where "id" =')) {
      const id = String(params[0] ?? "");
      const u = users.find((row) => row.id === id);
      return u ? [u] : [];
    }
    if (sqlText.includes('as "isblockedbyowner"') && sqlText.includes('from "user_block"')) {
      const ownerId = String(params[0] ?? "");
      const viewerId = String(params[1] ?? "");
      return [
        {
          isBlockedByOwner: blocks.some((b) => b.blockerId === ownerId && b.blockedId === viewerId),
          isBlockedByViewer: blocks.some((b) => b.blockerId === viewerId && b.blockedId === ownerId),
        },
      ];
    }
    if (sqlText.includes('from "user_block"') && sqlText.includes('as "otherid"')) {
      const targetId = String(params[0] ?? "");
      const rows: Array<{ otherId: string }> = [];
      for (const b of blocks) {
        if (b.blockerId === targetId) rows.push({ otherId: b.blockedId });
        if (b.blockedId === targetId) rows.push({ otherId: b.blockerId });
      }
      return rows;
    }
    if (sqlText.includes('as "vieweremail"') && sqlText.includes('as "viewerrole"')) {
      return [{ viewerEmail: null, viewerRole: "user" }];
    }
    if (sqlText.includes("with user_activities as") && sqlText.includes("count(*)")) {
      const canViewListsParam = Boolean(params[2]);
      const canViewFavoritesParam = Boolean(params[3]);
      let total = 1; // 1 watched_episode
      if (canViewListsParam) total += 1; // 1 tracking_added
      if (canViewFavoritesParam) total += 1; // 1 favorite_added
      return [{ total }];
    }
    if (sqlText.includes("with user_activities as")) {
      const canViewListsParam = Boolean(params[2]);
      const canViewFavoritesParam = Boolean(params[3]);
      const out: Array<Record<string, unknown>> = [
        {
          id: "watched:anime-1:ep-1:20260105000000000",
          type: "watched_episode",
          createdAt: "2026-01-05T00:00:00.000Z",
          description: "Atualizou o progresso de Frieren para o episódio 1.",
          resourceId: "anime-1",
          resourceTitle: "Frieren",
          resourceCover: "https://example.com/c.jpg",
          resourceType: "anime",
          metadata: JSON.stringify({
            episodeId: "ep-1",
            episodeNumber: 1,
            origin: "playback",
            status: canViewListsParam ? "watching" : null,
          }),
        },
      ];
      if (canViewListsParam) {
        out.push({
          id: "tracking_add:anime-1:20260104000000000",
          type: "tracking_added",
          createdAt: "2026-01-04T00:00:00.000Z",
          description: "Começou a assistir Frieren.",
          resourceId: "anime-1",
          resourceTitle: "Frieren",
          resourceCover: "https://example.com/c.jpg",
          resourceType: "anime",
          metadata: JSON.stringify({ status: "watching", score: 9, episodeNumber: 12 }),
        });
      }
      if (canViewFavoritesParam) {
        out.push({
          id: "fav:fav-1",
          type: "favorite_added",
          createdAt: "2026-01-03T00:00:00.000Z",
          description: "Adicionou anime aos favoritos",
          resourceId: "anime-1",
          resourceTitle: "Frieren",
          resourceCover: "https://example.com/c.jpg",
          resourceType: "anime",
          metadata: JSON.stringify({ targetType: "anime" }),
        });
      }
      return out;
    }
    if (sqlText.includes('from "user_anime_tracking" uat')) {
      return SAMPLE_TRACKING_ROWS;
    }
    if (sqlText.includes('from "user_favorite" uf')) {
      return [
        {
          id: "fav-1",
          userId: "owner-1",
          targetType: "anime",
          position: 0,
          createdAt,
          animeSnapshot: JSON.stringify({ title: "Frieren", cover: "https://example.com/c.jpg" }),
          targetId: "anime-1",
          title: "Frieren",
          nativeTitle: "葬送のフリーレン",
          image: "https://example.com/c.jpg",
          banner: null,
          description: null,
          subtitle: null,
        },
      ];
    }
    return [];
  });

  const profileSql = makeSqlTag("profile", calls, (sqlText, params) => {
    if (sqlText.includes('from "profile"') && sqlText.includes('lower("nick") =')) {
      return String(params[0] ?? "").toLowerCase() === "alice" ? [profile] : [];
    }
    if (sqlText.includes('from "profile"') && sqlText.includes('where "userid" =')) {
      return String(params[0] ?? "") === "owner-1" ? [profile] : [];
    }
    return [];
  });

  const socialSql = makeSqlTag("social", calls, (sqlText, params) => {
    if (sqlText.includes('from "user_follow"') && sqlText.includes("select exists")) {
      const followerId = String(params[0] ?? "");
      const followingId = String(params[1] ?? "");
      return [
        { exists: follows.some((f) => f.followerId === followerId && f.followingId === followingId) },
      ];
    }
    if (sqlText.includes('from "user_follow_request"') && sqlText.includes("select exists")) {
      return [{ exists: false }];
    }
    if (sqlText.includes('from "user_follow"') && sqlText.includes("count(*)")) {
      return [{ count: String(follows.length) }];
    }
    return [];
  });

  const commentsSql = makeSqlTag("comments", calls, (sqlText) => {
    if (sqlText.includes('from "comment"') && sqlText.includes("count(*)")) {
      return [{ count: "3" }];
    }
    return [];
  });

  return { coreSql, profileSql, socialSql, commentsSql, calls };
}

async function runTests() {
  // 1. Matriz completa: privacyLists x visitante
  const matrix: Array<{
    level: PrivacyLevel;
    viewerLabel: string;
    viewerId: string | null;
    expectedCanViewLists: boolean;
    expectedBlocked?: boolean;
  }> = [
    // Público
    { level: "public", viewerLabel: "anônimo", viewerId: null, expectedCanViewLists: true },
    { level: "public", viewerLabel: "não seguidor", viewerId: "stranger-1", expectedCanViewLists: true },
    { level: "public", viewerLabel: "seguidor aprovado", viewerId: "follower-1", expectedCanViewLists: true },
    { level: "public", viewerLabel: "proprietário", viewerId: "owner-1", expectedCanViewLists: true },
    // Seguidores
    { level: "followers", viewerLabel: "anônimo", viewerId: null, expectedCanViewLists: false },
    { level: "followers", viewerLabel: "não seguidor", viewerId: "stranger-1", expectedCanViewLists: false },
    { level: "followers", viewerLabel: "seguidor aprovado", viewerId: "follower-1", expectedCanViewLists: true },
    { level: "followers", viewerLabel: "proprietário", viewerId: "owner-1", expectedCanViewLists: true },
    // Somente Eu
    { level: "private", viewerLabel: "anônimo", viewerId: null, expectedCanViewLists: false },
    { level: "private", viewerLabel: "não seguidor", viewerId: "stranger-1", expectedCanViewLists: false },
    { level: "private", viewerLabel: "seguidor aprovado", viewerId: "follower-1", expectedCanViewLists: false },
    { level: "private", viewerLabel: "proprietário", viewerId: "owner-1", expectedCanViewLists: true },
    // Bloqueio prevalece sobre privacyLists = "public"
    { level: "public", viewerLabel: "bloqueado", viewerId: "blocked-1", expectedCanViewLists: false, expectedBlocked: true },
  ];

  for (const row of matrix) {
    const blocks = row.expectedBlocked ? [{ blockerId: "owner-1", blockedId: "blocked-1" }] : [];
    const { coreSql, profileSql, socialSql, commentsSql, calls } = createMocks({
      privacyLists: row.level,
      privacyFavorites: "public",
      blocks,
    });

    // 1a. executeGetPublicProfileBundle
    const bundle = await executeGetPublicProfileBundle(
      coreSql,
      "alice",
      row.viewerId,
      socialSql,
      profileSql,
      commentsSql,
    );
    assert.equal(
      bundle.profile.bannerUrl,
      SAMPLE_BANNER,
      `Banner deve continuar público em (${row.level} / ${row.viewerLabel})`,
    );
    assert.equal(
      bundle.privacy.canViewLists,
      row.expectedCanViewLists,
      `canViewLists incorreto em (${row.level} / ${row.viewerLabel})`,
    );

    if (row.viewerId === "owner-1") {
      assert.equal(bundle.profile.isOwner, true);
    } else if (row.expectedCanViewLists) {
      assert.equal(bundle.trackingStats.totalEntries, 2);
      assert.equal(bundle.trackingStats.counts.watching, 1);
      assert.equal(bundle.trackingStats.counts.completed, 1);
      assert.equal(bundle.trackingStats.episodesWatched, 36);
      assert.equal(bundle.trackingStats.meanScore, "9.5");
    } else {
      assert.equal(bundle.trackingStats.totalEntries, 0);
      assert.equal(bundle.trackingStats.counts.watching, 0);
      assert.equal(bundle.trackingStats.counts.completed, 0);
      assert.equal(bundle.trackingStats.episodesWatched, 0);
      assert.equal(bundle.trackingStats.meanScore, null);
      assert.equal(
        calls.some((c) => c.sql.toLowerCase().includes('from "user_anime_tracking" uat')),
        false,
        `Não deve consultar tracking stats (user_anime_tracking uat) no bundle (${row.level} / ${row.viewerLabel})`,
      );
    }

    // 1b. Permissão independente de favoritos preservada (exceto bloqueado e redirect do dono)
    if (row.viewerId !== "owner-1" && !row.expectedBlocked) {
      assert.equal(bundle.privacy.canViewFavorites, true);
      assert.equal(
        bundle.favoritesGrouped.anime.length,
        1,
        `Favoritos públicos devem continuar visíveis em (${row.level} / ${row.viewerLabel})`,
      );
    }

    // 1c. executeGetPublicTrackingStatsSummary
    const summaryCallsStart = calls.length;
    if (row.expectedCanViewLists) {
      const summary = await executeGetPublicTrackingStatsSummary(
        coreSql,
        "owner-1",
        row.viewerId,
        { privacy: bundle.privacy, profileSql },
      );
      assert.equal(summary.totalEntries, 2);
      assert.equal(summary.episodesWatched, 36);
    } else {
      await assert.rejects(
        () =>
          executeGetPublicTrackingStatsSummary(coreSql, "owner-1", row.viewerId, {
            privacy: bundle.privacy,
            profileSql,
          }),
        /privad|não foi possível acessar/i,
      );
      assert.equal(
        calls.slice(summaryCallsStart).some((c) => c.sql.toLowerCase().includes('"user_anime_tracking"')),
        false,
        `Stats summary não deve consultar tracking quando negado (${row.level} / ${row.viewerLabel})`,
      );
    }

    // 1d. executeGetPublicAnimeTracking
    const trackingCallsStart = calls.length;
    if (row.expectedCanViewLists) {
      const list = await executeGetPublicAnimeTracking(coreSql, "owner-1", row.viewerId, {
        status: "watching",
        privacy: bundle.privacy,
        profileSql,
      });
      assert.equal(list.length, 1);
      assert.equal(list[0].animeId, "anime-1");
    } else {
      await assert.rejects(
        () =>
          executeGetPublicAnimeTracking(coreSql, "owner-1", row.viewerId, {
            status: "watching",
            privacy: bundle.privacy,
            profileSql,
          }),
        /privad|não foi possível acessar/i,
      );
      assert.equal(
        calls.slice(trackingCallsStart).some((c) => c.sql.toLowerCase().includes('"user_anime_tracking"')),
        false,
        `Public tracking não deve consultar DB quando negado (${row.level} / ${row.viewerLabel})`,
      );
    }

    // 1e. executeGetPublicAnimeTrackingPaginated
    const paginatedCallsStart = calls.length;
    if (row.expectedCanViewLists) {
      const page = await executeGetPublicAnimeTrackingPaginated(coreSql, "owner-1", row.viewerId, {
        status: "completed",
        page: 1,
        limit: 24,
        privacy: bundle.privacy,
        profileSql,
      });
      assert.equal(page.items.length, 1);
      assert.equal(page.items[0].animeId, "anime-2");
    } else {
      await assert.rejects(
        () =>
          executeGetPublicAnimeTrackingPaginated(coreSql, "owner-1", row.viewerId, {
            status: "completed",
            page: 1,
            limit: 24,
            privacy: bundle.privacy,
            profileSql,
          }),
        /privad|não foi possível acessar/i,
      );
      assert.equal(
        calls.slice(paginatedCallsStart).some((c) => c.sql.toLowerCase().includes('"user_anime_tracking"')),
        false,
        `Paginated tracking não deve consultar DB quando negado (${row.level} / ${row.viewerLabel})`,
      );
    }
  }
  console.log("✓ Matriz completa (13 combinações × 4 funções backend) PASSOU.");

  // 2. executeGetUserActivities: SQL, countQuery, metadata.status e independência de favoritos
  {
    const { coreSql, calls } = createMocks({ privacyLists: "private", privacyFavorites: "public" });

    // Caso 2a: canViewLists=false, canViewFavorites=true (visitante / seguidor com listas privadas)
    const deniedRes = await executeGetUserActivities(
      coreSql,
      "owner-1",
      { isOwner: false, canViewLists: false, canViewFavorites: true },
      1,
      1, // limit 1 para forçar countQuery
      { includeCount: true, preview: false },
    );

    const activitySelectCall = calls.find((c) => c.sql.includes("WITH user_activities AS"));
    const activityCountCall = calls.find((c) => c.sql.includes("count(*)::int AS total FROM user_activities"));
    assert.ok(activitySelectCall, "Deve executar selectQuery de atividades");
    assert.ok(activityCountCall, "Deve executar countQuery de atividades quando lota a página");

    // Verificar filtro SQL no branch tracking_added e no countQuery e mascaramento em watched_episode
    assert.ok(
      activitySelectCall.sql.includes("CASE WHEN $3::boolean = true THEN uat.\"status\" ELSE NULL END"),
      "Branch watched_episode deve mascarar uat.status quando $3::boolean for false",
    );
    assert.ok(
      /FROM "user_anime_tracking" uat[\s\S]*?WHERE uat\."userId" = \$1\s+AND \(\$3::boolean = true\)/.test(
        activitySelectCall.sql,
      ),
      "Branch user_anime_tracking em selectQuery deve exigir ($3::boolean = true)",
    );
    assert.ok(
      activityCountCall.sql.includes('FROM "user_anime_tracking" uat') &&
        activityCountCall.sql.includes('WHERE uat."userId" = $1 AND ($3::boolean = true)'),
      "countQuery deve exigir ($3::boolean = true) em user_anime_tracking",
    );
    assert.equal(activitySelectCall.params[2], false, "$3 (canViewLists) deve ser false");
    assert.equal(activitySelectCall.params[3], true, "$4 (canViewFavorites) deve ser true");
    assert.equal(activityCountCall.params[2], false);
    assert.equal(activityCountCall.params[3], true);

    assert.equal(deniedRes.items.some((i) => i.type === "tracking_added"), false);
    assert.equal(deniedRes.items.some((i) => i.type === "favorite_added"), true);
    const watchedDenied = deniedRes.items.find((i) => i.type === "watched_episode");
    assert.ok(watchedDenied);
    assert.equal((watchedDenied.metadata as { status?: unknown })?.status, null);
    assert.equal(deniedRes.total, 2, "total deve excluir tracking_added (1 watched + 1 fav)");

    // Caso 2b: canViewLists=true (proprietário ou seguidor permitido)
    const allowedRes = await executeGetUserActivities(
      coreSql,
      "owner-1",
      { isOwner: true, canViewLists: true, canViewFavorites: true },
      1,
      1,
      { includeCount: true, preview: false },
    );
    assert.equal(allowedRes.items.some((i) => i.type === "tracking_added"), true);
    const watchedAllowed = allowedRes.items.find((i) => i.type === "watched_episode");
    assert.equal((watchedAllowed?.metadata as { status?: unknown })?.status, "watching");
    assert.equal(allowedRes.total, 3, "total deve incluir tracking_added (1 watched + 1 tracking + 1 fav)");
  }
  console.log("✓ executeGetUserActivities (branch tracking_added, countQuery, metadata.status e favoritos independentes) PASSOU.");

  // 3. Frontend ProfileOverviewSpace via renderToStaticMarkup
  {
    const sampleStats: AnimeTrackingStatsSummary = {
      counts: { all: 2, watching: 1, completed: 1, on_hold: 0, dropped: 0, planning: 0 },
      totalEntries: 2,
      episodesWatched: 36,
      scoredCount: 2,
      scoreSum: 19,
      meanScore: "9.5",
    };

    const hiddenHtml = renderToStaticMarkup(
      React.createElement(ProfileOverviewSpace, {
        trackingStats: sampleStats,
        favoritesGrouped: EMPTY_FAVORITES_GROUPED,
        isOwner: false,
        canViewLists: false,
        profileNick: "alice",
      }),
    );
    assert.ok(
      hiddenHtml.includes("Estatísticas de animes privadas"),
      "Visitante sem permissão deve ver aviso de estatísticas privadas",
    );
    assert.ok(!hiddenHtml.includes("Mean Score"), "Não deve renderizar Mean Score quando canViewLists=false");
    assert.ok(!hiddenHtml.includes("Days Watched"), "Não deve renderizar Days Watched quando canViewLists=false");
    assert.ok(!hiddenHtml.includes("Distribuição por Status"), "Não deve renderizar barra de status quando canViewLists=false");

    const rootRoute = createRootRoute();
    const testRouter = createRouter({
      routeTree: rootRoute,
      history: createMemoryHistory({ initialEntries: ["/account"] }),
    });
    const ownerHtml = renderToStaticMarkup(
      React.createElement(
        RouterContextProvider,
        { router: testRouter },
        React.createElement(ProfileOverviewSpace, {
          trackingStats: sampleStats,
          favoritesGrouped: EMPTY_FAVORITES_GROUPED,
          isOwner: true,
          canViewLists: false,
        }),
      ),
    );
    assert.ok(ownerHtml.includes("Anime Stats"), "Proprietário continua vendo suas estatísticas");
    assert.ok(ownerHtml.includes("Mean Score"), "Proprietário continua vendo Mean Score");
    assert.ok(!ownerHtml.includes("Estatísticas de animes privadas"));
  }
  console.log("✓ ProfileOverviewSpace (ocultação de Anime Stats + acesso do proprietário) PASSOU.");

  // 4. Verificação estática: ?status=..., ProfileNavRail e descrições de privacidade
  {
    const profileRouteSrc = fs.readFileSync(
      path.resolve(process.cwd(), "src/routes/profile.$nick.tsx"),
      "utf8",
    );
    assert.ok(
      profileRouteSrc.includes("if (!profile.canViewLists)") &&
        profileRouteSrc.includes("Listas de animes privadas"),
      "Rota /profile/$nick?status=... deve bloquear quando !profile.canViewLists",
    );
    assert.ok(
      profileRouteSrc.includes("animes: profile.canViewLists ? (trackingStats?.totalEntries ?? 0) : 0"),
      "ProfileNavRail deve ocultar contador de animes quando !profile.canViewLists",
    );
    assert.ok(
      profileRouteSrc.includes("canViewLists={profile.canViewLists}"),
      "profile.$nick.tsx deve passar canViewLists para ProfileOverviewSpace",
    );

    const modalSrc = fs.readFileSync(
      path.resolve(process.cwd(), "src/components/profile/ProfilePrivacyModal.tsx"),
      "utf8",
    );
    const settingsSrc = fs.readFileSync(
      path.resolve(process.cwd(), "src/routes/settings-privacy.tsx"),
      "utf8",
    );
    const expectedDesc =
      "Listas de animes, status de acompanhamento, Anime Stats, estatísticas e histórico de acompanhamento nas atividades";
    assert.ok(modalSrc.includes(expectedDesc), "ProfilePrivacyModal deve exibir nova descrição");
    assert.ok(settingsSrc.includes(expectedDesc), "settings-privacy deve exibir nova descrição");
  }
  console.log("✓ Verificações estáticas (?status=..., ProfileNavRail e descrições) PASSARAM.");

  console.log("\n=== TODOS OS TESTES DE PRIVACIDADE DE LISTAS DE ANIMES PASSARAM! ===");
}

runTests().catch((err) => {
  console.error("ERRO NOS TESTES DE PRIVACIDADE DE LISTAS:", err);
  process.exit(1);
});

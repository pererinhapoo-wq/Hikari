import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

import {
  adminMiddleware,
  authMiddleware,
  optionalAuthMiddleware,
} from "@/lib/auth/middleware";
import type { Sql } from "@/lib/db";
import { getCore2Sql } from "@/lib/core2-db";
import { FALLBACK_ANIMES } from "@/lib/fallback-catalog";
import { ensureUserProfile } from "@/lib/profile-provision";
import {
  createEmptyFavoritesGrouped,
  executeGetMyProfileFavorites,
  executeGetPublicProfileFavorites,
} from "@/lib/profile-favorites.functions";
import {
  executeGetMyTrackingStatsSummary,
  executeGetPublicTrackingStatsSummary,
} from "@/lib/profile-tracking.functions";
import type { ProfileFavoriteItem, ProfileFavoritesGrouped } from "@/types/favorite";
import {
  type AnimeTrackingStatsSummary,
  createEmptyTrackingStatsSummary,
} from "@/types/profile-tracking";
import { resolveCatalogMetadataMap } from "@/lib/anime-identity";
import { resolveStudioProfileImage } from "@/lib/studio-logos";
import {
  getSocialSql,
  assertTransactionalSocialOverride,
  withSocialTransaction,
} from "@/lib/social-db";
import { getCommentsSql } from "@/lib/comments-db";
import { getCatalogSql } from "@/lib/catalog-db";
import { getOperationsSql } from "@/lib/operations-db";
import {
  fetchProfileByUserId,
  fetchProfileMapByUserIds,
  getProfileSql,
  fetchProfilePrivacyByUserId,
  resolveProfileSql,
} from "@/lib/profile-db";
import {
  getBlockedUserIds,
  getMutualBlockedUserIds,
  hydrateProfilesFromCore,
  socialCountFollowers,
  socialCountFollowing,
  socialGetFollowerIds,
  socialGetFollowingIds,
  socialIsFollowing,
  socialHasPendingRequest,
  socialFilterFollowingSet,
  socialFilterFollowersSet,
  socialFilterPendingRequestsSet,
  socialGetReceivedFollowRequests,
  socialGetSentFollowRequests,
} from "@/lib/social-queries";
import {
  capturePreBlockFollowWatermark,
  socialFollowUser,
  socialUnfollowUser,
  socialCancelFollowRequest,
  socialAcceptFollowRequest,
  socialRejectFollowRequest,
  socialRemoveFollower,
  socialClearFollowRequestsOnBlock,
} from "@/lib/social-mutations";
import {
  socialOperationIdSchema,
  validateSocialOperationId,
} from "@/lib/social-operation-id";

export type SectionPrivacyLevel = "public" | "followers" | "private";
export type AccountType = "public" | "private";
export type ProfileBadgeType = "H" | "ADMIN" | "NEXUS";

export interface EvaluatedPrivacy {
  isOwner: boolean;
  isFollower: boolean;
  isBlocked: boolean;
  isBlockedByMe: boolean;
  isBlockedByTarget: boolean;
  accountType: AccountType;
  allowFollowers: boolean;
  privacyLists: SectionPrivacyLevel;
  privacyFavorites: SectionPrivacyLevel;
  privacyHistory: SectionPrivacyLevel;
  privacyComments: SectionPrivacyLevel;
  privacyFollowers: SectionPrivacyLevel;
  canViewAccount: boolean;
  canViewLists: boolean;
  canViewFavorites: boolean;
  canViewHistory: boolean;
  canViewComments: boolean;
  canViewFollowers: boolean;
}

export type UserProfile = {
  userId?: string;
  name?: string;
  email?: string;
  image?: string | null;
  bannerUrl?: string | null;
  nick: string;
  bio: string;
  favorites: string[];
  commentCount: number;
  followersCount: number;
  followingCount: number;
  // Campos de privacidade (Migration 0020)
  accountType: AccountType;
  allowFollowers: boolean;
  privacyLists: SectionPrivacyLevel;
  privacyFavorites: SectionPrivacyLevel;
  privacyHistory: SectionPrivacyLevel;
  privacyComments: SectionPrivacyLevel;
  privacyFollowers: SectionPrivacyLevel;
  isVerified?: boolean;
  verifiedBlue?: boolean;
  badgeH?: boolean;
  badgeAdmin?: boolean;
  badgeNexus?: boolean;
  createdAt?: string | null;
};

export type FollowRelationshipStatus =
  | "self"
  | "following"
  | "requested"
  | "none";

export interface UserRelationship {
  targetUserId: string;
  isSelf: boolean;
  isFollowing: boolean;
  isFollowedBy: boolean;
  hasPendingRequestFromViewer: boolean;
  hasPendingRequestToViewer: boolean;
  isBlocked: boolean;
  isBlockedByMe: boolean;
  isBlockedByTarget: boolean;
  targetAccountType: AccountType;
  targetAllowFollowers: boolean;
  relationStatus: FollowRelationshipStatus;
}

export type BlockedUserItem = {
  id: string;
  userId: string;
  nick: string;
  username: string;
  name: string;
  image: string | null;
  blockedAt: string;
};

export interface UserBlockStatus {
  targetUserId: string;
  isBlockedByMe: boolean;
  isBlockedByTarget: boolean;
  hasBlock: boolean;
  isBlocked: boolean;
}

export type FollowRequestItem = {
  requesterId: string;
  targetId: string;
  status: "pending" | "rejected";
  createdAt: string;
  updatedAt: string;
  nick: string;
  name: string;
  image: string | null;
};

export type PublicUserProfile = {
  userId: string;
  name?: string;
  nick: string;
  bio: string;
  image: string | null;
  bannerUrl?: string | null;
  commentCount: number;
  followersCount: number;
  followingCount: number;
  isFollowing: boolean;
  isFollowedBy: boolean;
  hasPendingRequest: boolean;
  relationStatus: FollowRelationshipStatus;
  isBlocked?: boolean;
  isBlockedByMe?: boolean;
  isBlockedByTarget?: boolean;
  // Permissões e privacidade avaliadas no servidor
  accountType: AccountType;
  allowFollowers: boolean;
  privacyLists: SectionPrivacyLevel;
  privacyFavorites: SectionPrivacyLevel;
  privacyHistory: SectionPrivacyLevel;
  privacyComments: SectionPrivacyLevel;
  privacyFollowers: SectionPrivacyLevel;
  isOwner: boolean;
  canViewContent: boolean;
  canViewLists: boolean;
  canViewFavorites: boolean;
  canViewHistory: boolean;
  canViewComments: boolean;
  canViewFollowers: boolean;
  isVerified: boolean;
  verifiedBlue: boolean;
  badgeH: boolean;
  badgeAdmin: boolean;
  badgeNexus: boolean;
  canManageBadges?: boolean;
  createdAt?: string | null;
};

export type ProfileUser = {
  userId: string;
  nick: string;
  name: string;
  image: string | null;
  isFollowing: boolean;
  isVerified?: boolean;
  verifiedBlue?: boolean;
  followsViewer?: boolean;
  followsOpenProfile?: boolean;
  hasPendingRequest?: boolean;
  isBlocked?: boolean;
  allowFollowers?: boolean;
};

export type MyProfileComment = {
  id: string;
  animeId: string;
  episodeId: string;
  content: string;
  parentId: string | null;
  isSpoiler: boolean;
  createdAt: string;
  updatedAt: string;
  userId: string;
  userName: string;
  userImage: string | null;
  likes: number;
  liked: boolean;
  animeTitle?: string;
  animeCover?: string | null;
  imageUrl?: string | null;
};

export type PublicProfileComment = MyProfileComment;

export interface ProfileCommentsResponse {
  items: MyProfileComment[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  hasMore: boolean;
}

export type ActivityType =
  | "watched_episode"
  | "tracking_added"
  | "tracking_updated"
  | "favorite_added"
  | "list_created"
  | "list_item_added";

export interface UserActivityItem {
  id: string;
  type: ActivityType;
  createdAt: string;
  description: string;
  resourceId: string;
  resourceTitle: string;
  resourceCover: string | null;
  resourceType: "anime" | "list" | "character" | "studio" | "company" | "person";
  metadata?: {
    episodeId?: string;
    episodeNumber?: number;
    episodesWatched?: number;
    origin?: string;
    status?: string;
    score?: number | null;
    listId?: string;
    listTitle?: string;
    targetType?: string;
  };
}

export interface UserActivitiesResponse {
  items: UserActivityItem[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  hasMore: boolean;
  nextCursor?: string | null;
}

export interface PaginatedProfileUsers {
  items: ProfileUser[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  hasMore: boolean;
}

export interface PreloadedProfilePrivacyRow {
  accountType: string | null;
  allowFollowers: boolean | null;
  privacyLists: string | null;
  privacyFavorites: string | null;
  privacyHistory: string | null;
  privacyComments: string | null;
  privacyFollowers: string | null;
}

export interface PublicProfileSectionErrors {
  trackingStats?: boolean;
  favorites?: boolean;
}

export interface PublicProfileBundle {
  profile: PublicUserProfile;
  privacy: EvaluatedPrivacy;
  trackingStats: AnimeTrackingStatsSummary;
  favoritesGrouped: ProfileFavoritesGrouped;
  viewerUserId: string | null;
  sectionErrors?: PublicProfileSectionErrors;
}

export interface AccountProfileSectionErrors {
  requests?: boolean;
  trackingStats?: boolean;
  favorites?: boolean;
}

export interface AccountProfileBundle {
  profile: UserProfile;
  trackingStats: AnimeTrackingStatsSummary;
  favoritesItems: ProfileFavoriteItem[];
  favoritesGrouped: ProfileFavoritesGrouped;
  requestsCount: number;
  sectionErrors?: AccountProfileSectionErrors;
}

const MISSING_BADGE_COLUMN_WARNING_KEYS = new Set<string>();

export function isMissingBadgeColumnError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const errObj = err as { code?: unknown; message?: unknown; cause?: unknown };
  const causeObj =
    errObj.cause && typeof errObj.cause === "object"
      ? (errObj.cause as { code?: unknown; message?: unknown })
      : null;

  const code =
    typeof errObj.code === "string"
      ? errObj.code
      : typeof causeObj?.code === "string"
        ? causeObj.code
        : "";

  const message = `${typeof errObj.message === "string" ? errObj.message : ""} ${
    typeof causeObj?.message === "string" ? causeObj.message : ""
  }`;

  const isUndefinedColumn =
    code === "42703" || /column\b.*\bdoes not exist/i.test(message);
  if (!isUndefinedColumn) return false;

  return /\b(badgeh|badgeadmin|badgenexus)\b/i.test(message);
}

function isMissingVerifiedBlueColumnError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const errObj = err as { code?: unknown; message?: unknown; cause?: unknown };
  const causeObj =
    errObj.cause && typeof errObj.cause === "object"
      ? (errObj.cause as { code?: unknown; message?: unknown })
      : null;

  const code =
    typeof errObj.code === "string"
      ? errObj.code
      : typeof causeObj?.code === "string"
        ? causeObj.code
        : "";

  const message = `${typeof errObj.message === "string" ? errObj.message : ""} ${
    typeof causeObj?.message === "string" ? causeObj.message : ""
  }`;

  const isUndefinedColumn =
    code === "42703" || /column\b.*\bdoes not exist/i.test(message);
  if (!isUndefinedColumn) return false;

  return /\bverifiedblue\b/i.test(message);
}

function logMissingBadgeColumnWarning(context: string): void {
  if (MISSING_BADGE_COLUMN_WARNING_KEYS.has(context)) return;
  MISSING_BADGE_COLUMN_WARNING_KEYS.add(context);
  console.warn(
    `[profile] Colunas de selos (0053_profile_badges.sql) ausentes em "${context}" (SQLSTATE 42703). Aplicando fallback seguro com selos = false até executar npm run db:migrate.`,
  );
}

function parseFavorites(
  value: unknown,
): string[] {
  if (
    typeof value !== "string" ||
    !value
  ) {
    return [];
  }

  try {
    const parsed = JSON.parse(value);

    return Array.isArray(parsed)
      ? parsed.filter(
          (
            item,
          ): item is string =>
            typeof item === "string",
        )
      : [];
  } catch {
    return [];
  }
}

function normalizeNick(
  value: unknown,
): string {
  if (typeof value !== "string") {
    return "";
  }

  return value
    .trim()
    .replace(/^@+/, "")
    .toLowerCase()
    .slice(0, 100);
}

function isValidNick(
  nick: string,
): boolean {
  return /^[a-z0-9_]{3,30}$/.test(
    nick,
  );
}

/**
 * Avaliador central de privacidade e visibilidade de seções do perfil (Migration 0020).
 * Executado estritamente no servidor.
 */
export async function evaluateUserPrivacy(
  sql: Sql,
  ownerUserId: string,
  viewerUserId: string | null,
  preloadedProfile?: PreloadedProfilePrivacyRow,
  socialSqlOverride?: Sql,
  profileSqlOverride?: Sql,
): Promise<EvaluatedPrivacy> {
  const isOwner = Boolean(viewerUserId && viewerUserId === ownerUserId);

  let profile = preloadedProfile;
  if (!profile) {
    profile = await fetchProfilePrivacyByUserId(ownerUserId, profileSqlOverride);
  }
  const accountType: AccountType =
    profile?.accountType === "private" ? "private" : "public";
  const allowFollowers = profile?.allowFollowers ?? true;
  const privacyLists: SectionPrivacyLevel =
    (profile?.privacyLists as SectionPrivacyLevel) || "public";
  const privacyFavorites: SectionPrivacyLevel =
    (profile?.privacyFavorites as SectionPrivacyLevel) || "public";
  const privacyHistory: SectionPrivacyLevel =
    (profile?.privacyHistory as SectionPrivacyLevel) || "public";
  const privacyComments: SectionPrivacyLevel =
    (profile?.privacyComments as SectionPrivacyLevel) || "public";
  const privacyFollowers: SectionPrivacyLevel =
    (profile?.privacyFollowers as SectionPrivacyLevel) || "public";

  if (isOwner) {
    return {
      isOwner: true,
      isFollower: false,
      isBlocked: false,
      isBlockedByMe: false,
      isBlockedByTarget: false,
      accountType,
      allowFollowers,
      privacyLists,
      privacyFavorites,
      privacyHistory,
      privacyComments,
      privacyFollowers,
      canViewAccount: true,
      canViewLists: true,
      canViewFavorites: true,
      canViewHistory: true,
      canViewComments: true,
      canViewFollowers: true,
    };
  }

  let isFollower = false;
  let isBlocked = false;
  let isBlockedByMe = false;
  let isBlockedByTarget = false;

  if (viewerUserId) {
    try {
      const privacySocialSql = socialSqlOverride ?? (await getSocialSql());
    const blockRows = await privacySocialSql<{
      isBlockedByOwner: boolean;
      isBlockedByViewer: boolean;
    }>`
      select
        exists (
          select 1 from "social_block_fences"
          where "blockerId" = ${ownerUserId}
            and "blockedId" = ${viewerUserId}
            and "active" = true
        ) as "isBlockedByOwner",
        exists (
          select 1 from "social_block_fences"
          where "blockerId" = ${viewerUserId}
            and "blockedId" = ${ownerUserId}
            and "active" = true
        ) as "isBlockedByViewer"
    `;

    const r = blockRows[0];
    isBlockedByTarget = Boolean(r?.isBlockedByOwner);
    isBlockedByMe = Boolean(r?.isBlockedByViewer);
    isBlocked = Boolean(isBlockedByTarget || isBlockedByMe);

    if (!isBlocked) {
      try {
        isFollower = await socialIsFollowing(privacySocialSql, viewerUserId, ownerUserId);
      } catch {
        isFollower = false;
      }
    }
    } catch (err) {
      console.warn("[profile] SOCIAL indisponível ao avaliar privacidade:", err instanceof Error ? err.message : err);
      isFollower = false;
      // Sem SOCIAL não é possível validar bloqueios: mantém o perfil público
      // acessível, mas restringe todas as seções e ações sociais por segurança.
      isBlocked = true;
      isBlockedByMe = false;
      isBlockedByTarget = false;
    }
  }

  // Se houver bloqueio mútuo ativo:
  if (isBlocked) {
    return {
      isOwner: false,
      isFollower: false,
      isBlocked,
      isBlockedByMe,
      isBlockedByTarget,
      accountType,
      allowFollowers,
      privacyLists,
      privacyFavorites,
      privacyHistory,
      privacyComments,
      privacyFollowers,
      canViewAccount: accountType === "public",
      canViewLists: false,
      canViewFavorites: false,
      canViewHistory: false,
      canViewComments: false,
      canViewFollowers: false,
    };
  }

  // Se a conta for privada e o visitante não for seguidor aprovado:
  if (accountType === "private" && !isFollower) {
    return {
      isOwner: false,
      isFollower: false,
      isBlocked: false,
      isBlockedByMe: false,
      isBlockedByTarget: false,
      accountType,
      allowFollowers,
      privacyLists,
      privacyFavorites,
      privacyHistory,
      privacyComments,
      privacyFollowers,
      canViewAccount: false,
      canViewLists: false,
      canViewFavorites: false,
      canViewHistory: false,
      canViewComments: false,
      canViewFollowers: false,
    };
  }

  function canViewSection(level: SectionPrivacyLevel): boolean {
    if (level === "public") return true;
    if (level === "followers") return isFollower;
    return false; // se "private", apenas o proprietário
  }

  return {
    isOwner: false,
    isFollower,
    isBlocked: false,
    isBlockedByMe: false,
    isBlockedByTarget: false,
    accountType,
    allowFollowers,
    privacyLists,
    privacyFavorites,
    privacyHistory,
    privacyComments,
    privacyFollowers,
    canViewAccount: true,
    canViewLists: canViewSection(privacyLists),
    canViewFavorites: canViewSection(privacyFavorites),
    canViewHistory: canViewSection(privacyHistory),
    canViewComments: canViewSection(privacyComments),
    canViewFollowers: canViewSection(privacyFollowers),
  };
}

/* ============================================================ */
/* MEU PERFIL                                                     */
/* ============================================================ */

type ExecuteGetProfileMainRow = {
  userName: string | null;
  email: string | null;
  userImage: string | null;
  userCreatedAt: string | Date | null;
  nick: string | null;
  bio: string | null;
  favorites: string | null;
  displayName: string | null;
  avatarUrl: string | null;
  bannerUrl: string | null;
  accountType: string | null;
  allowFollowers: boolean | null;
  privacyLists: string | null;
  privacyFavorites: string | null;
  privacyHistory: string | null;
  privacyComments: string | null;
  privacyFollowers: string | null;
  isVerified: boolean | null;
  verifiedBlue: boolean | null;
  badgeH: boolean | null;
  badgeAdmin: boolean | null;
  badgeNexus: boolean | null;
  createdAt?: string | Date | null;
};

type ExecuteGetProfileRefreshedRow = {
  nick: string | null;
  bio: string | null;
  favorites: string | null;
  displayName: string | null;
  avatarUrl: string | null;
  bannerUrl: string | null;
  accountType: string | null;
  allowFollowers: boolean | null;
  privacyLists: string | null;
  privacyFavorites: string | null;
  privacyHistory: string | null;
  privacyComments: string | null;
  privacyFollowers: string | null;
  isVerified: boolean | null;
  verifiedBlue: boolean | null;
  badgeH: boolean | null;
  badgeAdmin: boolean | null;
  badgeNexus: boolean | null;
  createdAt?: string | Date | null;
};

async function queryMainUserProfileRow(
  sql: Sql,
  userId: string,
  profileSqlOverride?: Sql,
): Promise<ExecuteGetProfileMainRow | undefined> {
  const [userRows, profile] = await Promise.all([
    sql<{
      userName: string | null;
      email: string | null;
      userImage: string | null;
      userCreatedAt: string | Date | null;
    }>`
      select
        u."name" as "userName",
        u."email",
        u."image" as "userImage",
        u."createdAt" as "userCreatedAt"
      from "user" u
      where u."id" = ${userId}
      limit 1
    `,
    fetchProfileByUserId(userId, profileSqlOverride),
  ]);

  const user = userRows[0];
  if (!user && !profile) {
    return undefined;
  }

  return {
    userName: user?.userName ?? null,
    email: user?.email ?? null,
    userImage: user?.userImage ?? null,
    userCreatedAt: user?.userCreatedAt ?? null,
    nick: profile?.nick ?? null,
    bio: profile?.bio ?? null,
    favorites: profile?.favorites ?? null,
    displayName: profile?.displayName ?? null,
    avatarUrl: profile?.avatarUrl ?? null,
    bannerUrl: profile?.bannerUrl ?? null,
    accountType: profile?.accountType ?? "public",
    allowFollowers: profile?.allowFollowers ?? true,
    privacyLists: profile?.privacyLists ?? "public",
    privacyFavorites: profile?.privacyFavorites ?? "public",
    privacyHistory: profile?.privacyHistory ?? "public",
    privacyComments: profile?.privacyComments ?? "public",
    privacyFollowers: profile?.privacyFollowers ?? "public",
    isVerified: Boolean(profile?.isVerified),
    verifiedBlue: Boolean(profile?.verifiedBlue),
    badgeH: Boolean(profile?.badgeH),
    badgeAdmin: Boolean(profile?.badgeAdmin),
    badgeNexus: Boolean(profile?.badgeNexus),
    createdAt: profile?.createdAt ?? null,
  };
}

async function queryRefreshedProfileRow(
  profileSql: Sql,
  userId: string,
): Promise<ExecuteGetProfileRefreshedRow | undefined> {
  const profile = await fetchProfileByUserId(userId, profileSql);
  if (!profile) return undefined;
  return {
    nick: profile.nick,
    bio: profile.bio,
    favorites: profile.favorites,
    displayName: profile.displayName,
    avatarUrl: profile.avatarUrl,
    bannerUrl: profile.bannerUrl,
    accountType: profile.accountType,
    allowFollowers: profile.allowFollowers,
    privacyLists: profile.privacyLists,
    privacyFavorites: profile.privacyFavorites,
    privacyHistory: profile.privacyHistory,
    privacyComments: profile.privacyComments,
    privacyFollowers: profile.privacyFollowers,
    isVerified: profile.isVerified,
    verifiedBlue: profile.verifiedBlue,
    badgeH: profile.badgeH,
    badgeAdmin: profile.badgeAdmin,
    badgeNexus: profile.badgeNexus,
    createdAt: profile.createdAt ?? null,
  };
}

async function getSafeUserCommentCount(
  userId: string,
  commentsSqlOverride?: Sql,
): Promise<number> {
  try {
    const commentsSql = commentsSqlOverride ?? (await getCommentsSql());
    const rows = await commentsSql<{ count: string }>`
      select count(*)::text as count from "comment" where "userId" = ${userId}
    `;
    return Number(rows[0]?.count ?? "0") || 0;
  } catch {
    return 0;
  }
}

async function withProfileDependencyFallback<T>(
  dependency: "COMMENTS" | "SOCIAL",
  promise: Promise<T>,
  fallback: T,
  timeoutMs = 4_000,
): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.catch((err) => {
        console.warn(
          `[profile] ${dependency} indisponível; usando dados alternativos:`,
          err instanceof Error ? err.message : err,
        );
        return fallback;
      }),
      new Promise<T>((resolve) => {
        timeout = setTimeout(() => {
          console.warn(
            `[profile] ${dependency} excedeu ${timeoutMs}ms; carregamento principal continuará sem essa seção.`,
          );
          resolve(fallback);
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

export async function executeGetProfile(
  sql: Sql,
  userId: string,
  socialSqlOverride?: Sql,
  commentsSqlOverride?: Sql,
  profileSqlOverride?: Sql,
): Promise<UserProfile> {
  const profileSql = await resolveProfileSql(profileSqlOverride);
  const socialCountsPromise = (async () => {
    const socialSql = socialSqlOverride ?? (await getSocialSql());
    const blockedSet = await getBlockedUserIds(socialSql, userId);
    const blockedList = Array.from(blockedSet);
    const [followersCount, followingCount] = await Promise.all([
      socialCountFollowers(socialSql, userId, blockedList),
      socialCountFollowing(socialSql, userId, blockedList),
    ]);
    return { followersCount, followingCount };
  })();

  const [initialRow, commentCount, socialCounts] = await Promise.all([
    queryMainUserProfileRow(sql, userId, profileSql),
    withProfileDependencyFallback(
      "COMMENTS",
      getSafeUserCommentCount(userId, commentsSqlOverride),
      0,
    ),
    withProfileDependencyFallback(
      "SOCIAL",
      socialCountsPromise,
      { followersCount: 0, followingCount: 0 },
    ),
  ]);
  const { followersCount, followingCount } = socialCounts;

  let row = initialRow;

  // Auto-provisionamento seguro e idempotente para contas existentes sem perfil ou sem nick no banco PROFILE
  if (!row?.nick) {
    await ensureUserProfile(profileSql, {
      id: userId,
      name: row?.userName,
      image: row?.userImage,
    });

    const refreshed = await queryRefreshedProfileRow(profileSql, userId);
    if (refreshed) {
      row = {
        userName: row?.userName ?? null,
        email: row?.email ?? null,
        userImage: row?.userImage ?? null,
        userCreatedAt: row?.userCreatedAt ?? null,
        ...refreshed,
      };
    }
  }

  return {
    userId,
    name: row?.displayName || row?.userName || "",
    email: row?.email ?? "",
    image: row?.avatarUrl || row?.userImage || null,
    bannerUrl: row?.bannerUrl ?? null,
    nick: row?.nick ?? "",
    bio: row?.bio ?? "",
    favorites: parseFavorites(row?.favorites),
    commentCount,
    followersCount,
    followingCount,
    accountType: (row?.accountType === "private" ? "private" : "public") as AccountType,
    allowFollowers: row?.allowFollowers ?? true,
    privacyLists: (row?.privacyLists as SectionPrivacyLevel) || "public",
    privacyFavorites: (row?.privacyFavorites as SectionPrivacyLevel) || "public",
    privacyHistory: (row?.privacyHistory as SectionPrivacyLevel) || "public",
    privacyComments: (row?.privacyComments as SectionPrivacyLevel) || "public",
    privacyFollowers: (row?.privacyFollowers as SectionPrivacyLevel) || "public",
    isVerified: Boolean(row?.isVerified),
    verifiedBlue: Boolean(row?.verifiedBlue),
    badgeH: Boolean(row?.badgeH),
    badgeAdmin: Boolean(row?.badgeAdmin),
    badgeNexus: Boolean(row?.badgeNexus),
    createdAt: row?.userCreatedAt
      ? new Date(row.userCreatedAt).toISOString()
      : row?.createdAt
        ? new Date(row.createdAt).toISOString()
        : null,
  } satisfies UserProfile;
}

export const getProfile =
  createServerFn({
    method: "GET",
  })
    .middleware([authMiddleware])
    .handler(async ({ context }) => {
      const sql = await getCore2Sql();
      return executeGetProfile(sql, context.userId);
    });

/* ============================================================ */
/* PERFIL PÚBLICO                                                  */
/* ============================================================ */

type PublicProfileLookupRow = {
  userId: string;
  userName: string | null;
  userImage: string | null;
  name: string | null;
  nick: string | null;
  bio: string | null;
  image: string | null;
  bannerUrl: string | null;
  isVerified: boolean | null;
  verifiedBlue: boolean | null;
  badgeH: boolean | null;
  badgeAdmin: boolean | null;
  badgeNexus: boolean | null;
  userCreatedAt: string | Date | null;
  profileCreatedAt: string | Date | null;
  accountType: string | null;
  allowFollowers: boolean | null;
  privacyLists: string | null;
  privacyFavorites: string | null;
  privacyHistory: string | null;
  privacyComments: string | null;
  privacyFollowers: string | null;
};

function buildPublicProfileLookupRow(
  user: {
    id: string;
    name: string | null;
    image: string | null;
    createdAt: string | Date | null;
  },
  profile: Awaited<ReturnType<typeof fetchProfileByUserId>> | undefined,
): PublicProfileLookupRow {
  const cleanAvatar = profile?.avatarUrl?.trim() || "";
  const cleanUserImage = user.image?.trim() || "";
  const cleanBanner = profile?.bannerUrl?.trim() || "";
  return {
    userId: user.id,
    userName: user.name,
    userImage: user.image,
    name: profile?.displayName ?? user.name ?? null,
    nick: profile?.nick ?? null,
    bio: profile?.bio ?? null,
    image: cleanAvatar || cleanUserImage || null,
    bannerUrl: cleanBanner || null,
    isVerified: Boolean(profile?.isVerified),
    verifiedBlue: Boolean(profile?.verifiedBlue),
    badgeH: Boolean(profile?.badgeH),
    badgeAdmin: Boolean(profile?.badgeAdmin),
    badgeNexus: Boolean(profile?.badgeNexus),
    userCreatedAt: user.createdAt,
    profileCreatedAt: profile?.createdAt ?? null,
    accountType: profile?.accountType ?? "public",
    allowFollowers: profile?.allowFollowers ?? true,
    privacyLists: profile?.privacyLists ?? "public",
    privacyFavorites: profile?.privacyFavorites ?? "public",
    privacyHistory: profile?.privacyHistory ?? "public",
    privacyComments: profile?.privacyComments ?? "public",
    privacyFollowers: profile?.privacyFollowers ?? "public",
  };
}

async function queryPublicProfileByNick(
  sql: Sql,
  nick: string,
  profileSqlOverride?: Sql,
): Promise<PublicProfileLookupRow | undefined> {
  const profileSql = await resolveProfileSql(profileSqlOverride);
  let profileRow:
    | {
        userId: string;
        nick: string | null;
        bio: string | null;
        favorites: string | null;
        displayName: string | null;
        avatarUrl: string | null;
        bannerUrl: string | null;
        accountType: string | null;
        allowFollowers: boolean | null;
        privacyLists: string | null;
        privacyFavorites: string | null;
        privacyHistory: string | null;
        privacyComments: string | null;
        privacyFollowers: string | null;
        isVerified: boolean | null;
        verifiedBlue: boolean | null;
        badgeH: boolean | null;
        badgeAdmin: boolean | null;
        badgeNexus: boolean | null;
        createdAt: string | Date | null;
      }
    | undefined;

  try {
    const rows = await profileSql<NonNullable<typeof profileRow>>`
      select
        "userId",
        "nick",
        "bio",
        "favorites",
        "displayName",
        "avatarUrl",
        "bannerUrl",
        "accountType",
        "allowFollowers",
        "privacyLists",
        "privacyFavorites",
        "privacyHistory",
        "privacyComments",
        "privacyFollowers",
        coalesce("isVerified", false) as "isVerified",
        coalesce("verifiedBlue", false) as "verifiedBlue",
        coalesce("badgeH", false) as "badgeH",
        coalesce("badgeAdmin", false) as "badgeAdmin",
        coalesce("badgeNexus", false) as "badgeNexus",
        "createdAt"
      from "profile"
      where lower("nick") = ${nick}
      limit 1
    `;
    profileRow = rows[0];
  } catch (err) {
    if (isMissingVerifiedBlueColumnError(err)) {
      const rows = await profileSql<NonNullable<typeof profileRow>>`
        select
          "userId",
          "nick",
          "bio",
          "favorites",
          "displayName",
          "avatarUrl",
          "bannerUrl",
          "accountType",
          "allowFollowers",
          "privacyLists",
          "privacyFavorites",
          "privacyHistory",
          "privacyComments",
          "privacyFollowers",
          coalesce("isVerified", false) as "isVerified",
          false as "verifiedBlue",
          coalesce("badgeH", false) as "badgeH",
          coalesce("badgeAdmin", false) as "badgeAdmin",
          coalesce("badgeNexus", false) as "badgeNexus",
          "createdAt"
        from "profile"
        where lower("nick") = ${nick}
        limit 1
      `;
      profileRow = rows[0];
    } else if (isMissingBadgeColumnError(err)) {
      logMissingBadgeColumnWarning("resolvePublicProfileRow:byNick");
      const rows = await profileSql<NonNullable<typeof profileRow>>`
        select
          "userId",
          "nick",
          "bio",
          "favorites",
          "displayName",
          "avatarUrl",
          "bannerUrl",
          "accountType",
          "allowFollowers",
          "privacyLists",
          "privacyFavorites",
          "privacyHistory",
          "privacyComments",
          "privacyFollowers",
          coalesce("isVerified", false) as "isVerified",
          false as "verifiedBlue",
          false as "badgeH",
          false as "badgeAdmin",
          false as "badgeNexus",
          "createdAt"
        from "profile"
        where lower("nick") = ${nick}
        limit 1
      `;
      profileRow = rows[0];
    } else {
      throw err;
    }
  }

  if (!profileRow) {
    return undefined;
  }

  const userRows = await sql<{
    id: string;
    name: string | null;
    image: string | null;
    createdAt: string | Date | null;
  }>`
    select "id", "name", "image", "createdAt"
    from "user"
    where "id" = ${profileRow.userId}
    limit 1
  `;
  const user = userRows[0];
  if (!user) {
    return undefined;
  }

  return buildPublicProfileLookupRow(user, {
    userId: profileRow.userId,
    nick: profileRow.nick,
    displayName: profileRow.displayName,
    bio: profileRow.bio,
    favorites: profileRow.favorites,
    avatarUrl: profileRow.avatarUrl,
    bannerUrl: profileRow.bannerUrl,
    accountType: profileRow.accountType === "private" ? "private" : "public",
    allowFollowers: profileRow.allowFollowers !== false,
    privacyLists: (profileRow.privacyLists as SectionPrivacyLevel) || "public",
    privacyFavorites: (profileRow.privacyFavorites as SectionPrivacyLevel) || "public",
    privacyHistory: (profileRow.privacyHistory as SectionPrivacyLevel) || "public",
    privacyComments: (profileRow.privacyComments as SectionPrivacyLevel) || "public",
    privacyFollowers: (profileRow.privacyFollowers as SectionPrivacyLevel) || "public",
    isVerified: Boolean(profileRow.isVerified),
    verifiedBlue: Boolean(profileRow.verifiedBlue),
    badgeH: Boolean(profileRow.badgeH),
    badgeAdmin: Boolean(profileRow.badgeAdmin),
    badgeNexus: Boolean(profileRow.badgeNexus),
    createdAt: profileRow.createdAt,
  });
}

async function queryPublicProfileByUserId(
  sql: Sql,
  targetUserId: string,
  profileSqlOverride?: Sql,
): Promise<PublicProfileLookupRow | undefined> {
  const [userRows, profile] = await Promise.all([
    sql<{
      id: string;
      name: string | null;
      image: string | null;
      createdAt: string | Date | null;
    }>`
      select "id", "name", "image", "createdAt"
      from "user"
      where "id" = ${targetUserId}
      limit 1
    `,
    fetchProfileByUserId(targetUserId, profileSqlOverride),
  ]);

  const user = userRows[0];
  if (!user) {
    return undefined;
  }

  return buildPublicProfileLookupRow(user, profile);
}

async function resolvePublicProfileRow(
  sql: Sql,
  rawNick: unknown,
  profileSqlOverride?: Sql,
): Promise<PublicProfileLookupRow> {
  const nick = normalizeNick(rawNick);
  if (!nick) {
    throw new Error("Nick não informado.");
  }

  const profileSql = await resolveProfileSql(profileSqlOverride);
  const rawInput =
    typeof rawNick === "string" ? rawNick.trim().replace(/^@+/, "") : "";

  // 1. Busca prioritária por nick utilizando o índice "profile_nick_unique_idx" no banco PROFILE
  let row = await queryPublicProfileByNick(sql, nick, profileSql);

  // 2. Se não encontrado por nick, buscar por ID exato na tabela "user" (CORE) + PROFILE
  if (!row && rawInput) {
    row = await queryPublicProfileByUserId(sql, rawInput, profileSql);
  }

  // 3. Fallback adicional para IDs normalizados caso rawInput divirja
  if (!row && nick && nick !== rawInput) {
    row = await queryPublicProfileByUserId(sql, nick, profileSql);
  }

  if (!row) {
    throw new Error("Esse perfil não existe.");
  }

  if (!row.nick || row.nick === "usuario") {
    const provisioned = await ensureUserProfile(profileSql, {
      id: row.userId,
      name: row.userName || row.name,
      image: row.userImage || row.image,
    });
    row = {
      ...row,
      nick: provisioned.nick,
    };
  }

  return row;
}

function buildPublicUserProfile(params: {
  row: PublicProfileLookupRow;
  privacy: EvaluatedPrivacy;
  commentCount: number;
  followersCount: number;
  followingCount: number;
  hasPendingRequest: boolean;
  isFollowedBy: boolean;
  canManageBadges: boolean;
}): PublicUserProfile {
  const {
    row,
    privacy,
    commentCount,
    followersCount,
    followingCount,
    hasPendingRequest,
    isFollowedBy,
    canManageBadges,
  } = params;

  const isBlocked = privacy.isBlocked;
  let relationStatus: FollowRelationshipStatus = "none";
  if (privacy.isOwner) {
    relationStatus = "self";
  } else if (isBlocked) {
    relationStatus = "none";
  } else if (privacy.isFollower) {
    relationStatus = "following";
  } else if (hasPendingRequest) {
    relationStatus = "requested";
  }

  return {
    userId: row.userId,
    name: row.name || row.nick || "Usuário",
    nick: row.nick || row.userId,
    bio: privacy.canViewAccount && !isBlocked ? (row.bio ?? "") : "",
    image: row.image,
    bannerUrl: row.bannerUrl ?? null,
    commentCount,
    followersCount,
    followingCount,
    isFollowing: isBlocked ? false : privacy.isFollower,
    isFollowedBy,
    hasPendingRequest,
    relationStatus,
    isBlocked,
    isBlockedByMe: privacy.isBlockedByMe,
    isBlockedByTarget: privacy.isBlockedByTarget,
    accountType: privacy.accountType,
    allowFollowers: privacy.allowFollowers,
    privacyLists: privacy.privacyLists,
    privacyFavorites: privacy.privacyFavorites,
    privacyHistory: privacy.privacyHistory,
    privacyComments: privacy.privacyComments,
    privacyFollowers: privacy.privacyFollowers,
    isOwner: privacy.isOwner,
    canViewContent: privacy.canViewAccount,
    canViewLists: privacy.canViewLists,
    canViewFavorites: privacy.canViewFavorites,
    canViewHistory: privacy.canViewHistory,
    canViewComments: privacy.canViewComments,
    canViewFollowers: privacy.canViewFollowers,
    isVerified: Boolean(row.isVerified),
    verifiedBlue: Boolean(row.verifiedBlue),
    badgeH: Boolean(row.badgeH),
    badgeAdmin: Boolean(row.badgeAdmin),
    badgeNexus: Boolean(row.badgeNexus),
    canManageBadges,
    createdAt: row.userCreatedAt
      ? new Date(row.userCreatedAt).toISOString()
      : row.profileCreatedAt
        ? new Date(row.profileCreatedAt).toISOString()
        : null,
  };
}

export async function executeGetPublicProfile(
  sql: Sql,
  rawNick: unknown,
  viewerUserId: string | null,
  socialSqlOverride?: Sql,
  profileSqlOverride?: Sql,
  commentsSqlOverride?: Sql,
): Promise<PublicUserProfile> {
  const row = await resolvePublicProfileRow(sql, rawNick, profileSqlOverride);

  // Avaliação estrita de privacidade no servidor reutilizando os campos já carregados
  const privacy = await evaluateUserPrivacy(
    sql,
    row.userId,
    viewerUserId,
    row,
    socialSqlOverride,
    profileSqlOverride,
  );

  const checkPending = Boolean(
    viewerUserId && !privacy.isOwner && !privacy.isFollower && !privacy.isBlocked,
  );
  const checkFollowedBy = Boolean(
    viewerUserId && !privacy.isOwner && !privacy.isBlocked,
  );
  const checkViewerAdmin = Boolean(viewerUserId && !privacy.isOwner);
  let socialSql: Sql | null = null;
  try {
    socialSql = socialSqlOverride ?? (await getSocialSql());
  } catch (err) {
    console.warn("[profile] SOCIAL indisponível; relações sociais omitidas:", err instanceof Error ? err.message : err);
  }

  const profileSql = await resolveProfileSql(profileSqlOverride);
  const [viewerUserRows, viewerProfileRows, commentCount, blockedSet] = await Promise.all([
    checkViewerAdmin && viewerUserId
      ? sql<{ email: string | null }>`select "email" from "user" where "id" = ${viewerUserId} limit 1`
      : Promise.resolve([] as Array<{ email: string | null }>),
    checkViewerAdmin && viewerUserId
      ? sql<{ role: string | null }>`select "role" from "profile" where "userId" = ${viewerUserId} limit 1`
      : Promise.resolve([] as Array<{ role: string | null }>),
    privacy.canViewComments
      ? getSafeUserCommentCount(row.userId, commentsSqlOverride)
      : Promise.resolve(0),
    socialSql
      ? getMutualBlockedUserIds(socialSql, row.userId, viewerUserId).catch(() => new Set<string>())
      : Promise.resolve(new Set<string>()),
  ]);
  const coreMetaRows = [{
    viewerEmail: viewerUserRows[0]?.email ?? null,
    viewerRole: viewerProfileRows[0]?.role ?? null,
  }];

  let followersCount = 0;
  let followingCount = 0;
  let hasPendingRequest = false;
  let isFollowedBy = false;

  try {
    if (!socialSql) throw new Error("SOCIAL indisponível");
    const blockedList = Array.from(blockedSet);
    const [fCount, ingCount, pendingReq, followed] = await Promise.all([
      privacy.canViewFollowers
        ? socialCountFollowers(socialSql, row.userId, blockedList)
        : 0,
      privacy.canViewFollowers
        ? socialCountFollowing(socialSql, row.userId, blockedList)
        : 0,
      checkPending
        ? socialHasPendingRequest(socialSql, viewerUserId, row.userId)
        : false,
      checkFollowedBy
        ? socialIsFollowing(socialSql, row.userId, viewerUserId)
        : false,
    ]);
    followersCount = fCount;
    followingCount = ingCount;
    hasPendingRequest = pendingReq;
    isFollowedBy = followed;
  } catch {
    // Fail-open default
  }

  const meta = {
    viewerEmail: viewerUserRows[0]?.email ?? null,
    viewerRole: viewerProfileRows[0]?.role ?? null,
  };
  let canManageBadges = false;
  if (checkViewerAdmin && viewerUserId) {
    const { isAuthorizedAdminAccount } = await import("@/lib/auth/admin-guard");
    canManageBadges = await isAuthorizedAdminAccount({
      userId: viewerUserId,
      email: meta?.viewerEmail ?? null,
      profileRole: meta?.viewerRole ?? null,
    });
  }

  return buildPublicUserProfile({
    row,
    privacy,
    commentCount,
    followersCount,
    followingCount,
    hasPendingRequest: !privacy.isBlocked && hasPendingRequest,
    isFollowedBy: !privacy.isBlocked && isFollowedBy,
    canManageBadges,
  });
}

export const getPublicProfile =
  createServerFn({
    method: "GET",
  })
    .middleware([optionalAuthMiddleware])
    .validator((d: { nick: string }) => d)
    .handler(async ({ context, data }) => {
      const viewerUserId = context?.userId ?? null;
      const sql = await getCore2Sql();
      return executeGetPublicProfile(sql, data?.nick, viewerUserId);
    });

/**
 * Loader agregado para perfis públicos:
 * 1) Resolve perfil alvo e avalia privacidade no servidor usando apenas context.userId.
 * 2) Reutiliza a avaliação de privacidade em toda a requisição sem queries repetidas.
 * 3) Se for o próprio dono, retorna payload leve imediato para redirecionamento para /account.
 * 4) Busca em paralelo contagens sociais, acompanhamento mínimo e favoritos agrupados somente quando permitido.
 */
export async function executeGetPublicProfileBundle(
  sql: Sql,
  rawNick: unknown,
  viewerUserId: string | null,
  socialSqlOverride?: Sql,
  profileSqlOverride?: Sql,
  commentsSqlOverride?: Sql,
  catalogSqlOverride?: Sql,
): Promise<PublicProfileBundle> {
  const row = await resolvePublicProfileRow(sql, rawNick, profileSqlOverride);
  const privacy = await evaluateUserPrivacy(
    sql,
    row.userId,
    viewerUserId,
    row,
    socialSqlOverride,
    profileSqlOverride,
  );

  if (privacy.isOwner) {
    return {
      profile: buildPublicUserProfile({
        row,
        privacy,
        commentCount: 0,
        followersCount: 0,
        followingCount: 0,
        hasPendingRequest: false,
        isFollowedBy: false,
        canManageBadges: false,
      }),
      privacy,
      trackingStats: createEmptyTrackingStatsSummary(),
      favoritesGrouped: createEmptyFavoritesGrouped(),
      viewerUserId,
    };
  }

  const canFetchTracking =
    privacy.canViewAccount && !privacy.isBlocked && privacy.canViewLists;
  const canFetchFavorites =
    privacy.canViewAccount && !privacy.isBlocked && privacy.canViewFavorites;

  const checkPending = Boolean(viewerUserId && !privacy.isFollower && !privacy.isBlocked);
  const checkFollowedBy = Boolean(viewerUserId && !privacy.isBlocked);
  const checkViewerAdmin = Boolean(viewerUserId);
  let socialSql: Sql | null = null;
  try {
    socialSql = socialSqlOverride ?? (await getSocialSql());
  } catch (err) {
    console.warn("[profile] SOCIAL indisponível; relações sociais omitidas:", err instanceof Error ? err.message : err);
  }

  let trackingStatsFailed = false;
  let favoritesFailed = false;

  const profileSql = await resolveProfileSql(profileSqlOverride);
  const [viewerUserRows, viewerProfileRows, bundleCommentCount, blockedSet, trackingStats, favoritesRes] = await Promise.all([
    checkViewerAdmin && viewerUserId
      ? sql<{ email: string | null }>`select "email" from "user" where "id" = ${viewerUserId} limit 1`
      : Promise.resolve([] as Array<{ email: string | null }>),
    checkViewerAdmin && viewerUserId
      ? sql<{ role: string | null }>`select "role" from "profile" where "userId" = ${viewerUserId} limit 1`
      : Promise.resolve([] as Array<{ role: string | null }>),
    privacy.canViewComments
      ? getSafeUserCommentCount(row.userId, commentsSqlOverride)
      : Promise.resolve(0),
    socialSql
      ? getMutualBlockedUserIds(socialSql, row.userId, viewerUserId).catch(() => new Set<string>())
      : Promise.resolve(new Set<string>()),
    canFetchTracking
      ? (async () => {
          const trackingProfileSql = profileSqlOverride ?? sql;
          const trackingCatalogSql = catalogSqlOverride ?? sql;
          return executeGetPublicTrackingStatsSummary(
            trackingProfileSql,
            row.userId,
            viewerUserId,
            { privacy, catalogSql: trackingCatalogSql },
          );
        })().catch((err) => {
          trackingStatsFailed = true;
          console.warn(
            "[profile] Falha parcial ao carregar Anime Stats no perfil público:",
            err instanceof Error ? err.message : err,
          );
          return createEmptyTrackingStatsSummary();
        })
      : Promise.resolve(createEmptyTrackingStatsSummary()),
    canFetchFavorites
      ? (async () => {
          const favoritesProfileSql = profileSqlOverride ?? (await getProfileSql());
          const favoritesCatalogSql = catalogSqlOverride ?? (await getCatalogSql());
          return executeGetPublicProfileFavorites(favoritesProfileSql, row.userId, viewerUserId, {
            privacy,
            profileSql: favoritesProfileSql,
            catalogSql: favoritesCatalogSql,
          });
        })().catch((err) => {
          favoritesFailed = true;
          console.warn(
            "[profile] Falha parcial ao carregar favoritos no perfil público:",
            err instanceof Error ? err.message : err,
          );
          return { items: [], grouped: createEmptyFavoritesGrouped() };
        })
      : Promise.resolve({ items: [], grouped: createEmptyFavoritesGrouped() }),
  ]);

  let followersCount = 0;
  let followingCount = 0;
  let hasPendingRequest = false;
  let isFollowedBy = false;

  try {
    if (!socialSql) throw new Error("SOCIAL indisponível");
    const blockedList = Array.from(blockedSet);
    const [fCount, ingCount, pendingReq, followed] = await Promise.all([
      privacy.canViewFollowers
        ? socialCountFollowers(socialSql, row.userId, blockedList)
        : 0,
      privacy.canViewFollowers
        ? socialCountFollowing(socialSql, row.userId, blockedList)
        : 0,
      checkPending
        ? socialHasPendingRequest(socialSql, viewerUserId, row.userId)
        : false,
      checkFollowedBy
        ? socialIsFollowing(socialSql, row.userId, viewerUserId)
        : false,
    ]);
    followersCount = fCount;
    followingCount = ingCount;
    hasPendingRequest = pendingReq;
    isFollowedBy = followed;
  } catch {
    // Fail-open default
  }

  const meta = {
    viewerEmail: viewerUserRows[0]?.email ?? null,
    viewerRole: viewerProfileRows[0]?.role ?? null,
  };
  let canManageBadges = false;
  if (checkViewerAdmin && viewerUserId) {
    const { isAuthorizedAdminAccount } = await import("@/lib/auth/admin-guard");
    canManageBadges = await isAuthorizedAdminAccount({
      userId: viewerUserId,
      email: meta?.viewerEmail ?? null,
      profileRole: meta?.viewerRole ?? null,
    });
  }

  const sectionErrors: PublicProfileSectionErrors | undefined =
    trackingStatsFailed || favoritesFailed
      ? {
          ...(trackingStatsFailed ? { trackingStats: true } : {}),
          ...(favoritesFailed ? { favorites: true } : {}),
        }
      : undefined;

  return {
    profile: buildPublicUserProfile({
      row,
      privacy,
      commentCount: Number(bundleCommentCount ?? 0),
      followersCount,
      followingCount,
      hasPendingRequest: !privacy.isBlocked && hasPendingRequest,
      isFollowedBy: !privacy.isBlocked && isFollowedBy,
      canManageBadges,
    }),
    privacy,
    trackingStats,
    favoritesGrouped: favoritesRes.grouped,
    viewerUserId,
    ...(sectionErrors ? { sectionErrors } : {}),
  };
}

const publicProfileBundleSchema = z.object({
  nick: z.string().trim().min(1, "Nick não informado."),
});

export const getPublicProfileBundle = createServerFn({
  method: "GET",
})
  .middleware([optionalAuthMiddleware])
  .validator((d: { nick: string }) =>
    publicProfileBundleSchema.parse({ nick: d?.nick ?? "" }),
  )
  .handler(async ({ context, data }): Promise<PublicProfileBundle> => {
    // Nunca aceitar viewerUserId enviado pelo cliente: somente context.userId verificado no servidor
    const viewerUserId = context?.userId ?? null;
    const sql = await getCore2Sql();
    const [trackingProfileSql, trackingCatalogSql] = await Promise.all([
      getProfileSql(),
      getCatalogSql(),
    ]);
    return executeGetPublicProfileBundle(
      sql,
      data.nick,
      viewerUserId,
      undefined,
      trackingProfileSql,
      undefined,
      trackingCatalogSql,
    );
  });

/**
 * Loader agregado para o próprio perfil (/account):
 * Valida sessão exclusivamente no servidor (cookie ou Bearer token) e reúne
 * perfil, contagem de solicitações, resumo agregado de tracking e favoritos em paralelo
 * com isolamento de falhas parciais nas seções auxiliares.
 */
export async function executeGetAccountProfileBundle(
  sql: Sql,
  userId: string,
  socialSqlOverride?: Sql,
  commentsSqlOverride?: Sql,
  profileSqlOverride?: Sql,
  catalogSqlOverride?: Sql,
): Promise<AccountProfileBundle> {
  const cleanUserId = (userId || "").trim();
  if (!cleanUserId) {
    throw new Error("Usuário não autenticado.");
  }

  const accountProfileSql = profileSqlOverride ?? (await getProfileSql());
  const accountCatalogSql = catalogSqlOverride ?? (await getCatalogSql());
  const [profileSettled, requestsSettled, trackingSettled, favoritesSettled] =
    await Promise.allSettled([
      executeGetProfile(
        sql,
        cleanUserId,
        socialSqlOverride,
        commentsSqlOverride,
        profileSqlOverride,
      ),
      executeGetReceivedFollowRequestsCount(sql, cleanUserId, socialSqlOverride),
      executeGetMyTrackingStatsSummary(
        profileSqlOverride ?? sql,
        cleanUserId,
        catalogSqlOverride ?? sql,
      ),
      executeGetMyProfileFavorites(accountProfileSql, cleanUserId, { catalogSql: accountCatalogSql }),
    ]);

  if (profileSettled.status === "rejected") {
    throw profileSettled.reason;
  }

  const sectionErrors: AccountProfileSectionErrors = {};

  let requestsCount = 0;
  if (requestsSettled.status === "fulfilled") {
    requestsCount = requestsSettled.value.count;
  } else {
    sectionErrors.requests = true;
    console.warn(
      "[profile] Falha parcial ao carregar contagem de solicitações em /account:",
      requestsSettled.reason instanceof Error
        ? requestsSettled.reason.message
        : requestsSettled.reason,
    );
  }

  let trackingStats = createEmptyTrackingStatsSummary();
  if (trackingSettled.status === "fulfilled") {
    trackingStats = trackingSettled.value;
  } else {
    sectionErrors.trackingStats = true;
    console.warn(
      "[profile] Falha parcial ao carregar Anime Stats em /account:",
      trackingSettled.reason instanceof Error
        ? trackingSettled.reason.message
        : trackingSettled.reason,
    );
  }

  let favoritesItems: ProfileFavoriteItem[] = [];
  let favoritesGrouped = createEmptyFavoritesGrouped();
  if (favoritesSettled.status === "fulfilled") {
    favoritesItems = favoritesSettled.value.items;
    favoritesGrouped = favoritesSettled.value.grouped;
  } else {
    sectionErrors.favorites = true;
    console.warn(
      "[profile] Falha parcial ao carregar favoritos em /account:",
      favoritesSettled.reason instanceof Error
        ? favoritesSettled.reason.message
        : favoritesSettled.reason,
    );
  }

  const hasSectionErrors = Object.keys(sectionErrors).length > 0;

  return {
    profile: profileSettled.value,
    trackingStats,
    favoritesItems,
    favoritesGrouped,
    requestsCount,
    ...(hasSectionErrors ? { sectionErrors } : {}),
  };
}

export const getAccountProfileBundle = createServerFn({
  method: "GET",
})
  .middleware([authMiddleware])
  .handler(async ({ context }): Promise<AccountProfileBundle> => {
    const sql = await getCore2Sql();
    const [trackingProfileSql, trackingCatalogSql] = await Promise.all([
      getProfileSql(),
      getCatalogSql(),
    ]);
    return executeGetAccountProfileBundle(
      sql,
      context.userId,
      undefined,
      undefined,
      trackingProfileSql,
      trackingCatalogSql,
    );
  });

/* ============================================================ */
/* SEGUIDORES                                                      */
/* ============================================================ */

export async function executeGetProfileFollowers(
  sql: Sql,
  currentUserId: string | null,
  options?: { page?: number; limit?: number },
  socialSqlOverride?: Sql,
  profileSqlOverride?: Sql,
): Promise<PaginatedProfileUsers> {
  if (!currentUserId) {
    return {
      items: [],
      total: 0,
      page: 1,
      limit: 20,
      totalPages: 1,
      hasMore: false,
    };
  }

  const safePage = Math.max(1, options?.page ?? 1);
  const safeLimit = Math.max(1, Math.min(100, options?.limit ?? 20));
  const offset = (safePage - 1) * safeLimit;

  const socialSql = socialSqlOverride ?? (await getSocialSql());
  const blockedSet = await getBlockedUserIds(socialSql, currentUserId);
  const blockedList = Array.from(blockedSet);

  // SOCIAL: Contagem e IDs paginados dos seguidores
  const [total, followerRows] = await Promise.all([
    socialCountFollowers(socialSql, currentUserId, blockedList),
    socialGetFollowerIds(socialSql, currentUserId, blockedList, safeLimit, offset),
  ]);

  if (followerRows.length === 0) {
    const totalPages = Math.ceil(total / safeLimit) || 1;
    return {
      items: [],
      total,
      page: safePage,
      limit: safeLimit,
      totalPages,
      hasMore: safePage < totalPages,
    };
  }

  const followerIds = followerRows.map((r) => r.followerId);

  // 3. CORE + PROFILE: Hidratar perfis cadastrais e identidade visual
  // 4. SOCIAL: Verificar se o usuário segue de volta ou possui solicitação
  const [profilesMap, followingSet, pendingReqSet] = await Promise.all([
    hydrateProfilesFromCore(sql, followerIds, profileSqlOverride),
    socialFilterFollowingSet(socialSql, currentUserId, followerIds),
    socialFilterPendingRequestsSet(socialSql, currentUserId, followerIds),
  ]);

  const items: ProfileUser[] = followerRows.map((row) => {
    const profile = profilesMap.get(row.followerId);
    return {
      userId: row.followerId,
      nick: profile?.nick || row.followerId,
      name: profile?.name || "Usuário",
      image: profile?.image || null,
      isFollowing: followingSet.has(row.followerId),
      hasPendingRequest: pendingReqSet.has(row.followerId),
      isVerified: Boolean(profile?.isVerified),
      verifiedBlue: Boolean(profile?.verifiedBlue),
      followsOpenProfile: true,
      followsViewer: true,
      allowFollowers: profile?.allowFollowers ?? true,
    };
  });

  const totalPages = Math.ceil(total / safeLimit) || 1;

  return {
    items,
    total,
    page: safePage,
    limit: safeLimit,
    totalPages,
    hasMore: safePage < totalPages,
  };
}

export const getProfileFollowers =
  createServerFn({
    method: "GET",
  })
    .middleware([authMiddleware])
    .validator((d?: { page?: number; limit?: number }) => d)
    .handler(async ({
      context,
      data,
    }): Promise<PaginatedProfileUsers> => {
      const sql = await getCore2Sql();
      return executeGetProfileFollowers(sql, context?.userId ?? null, data);
    });

/* ============================================================ */
/* SEGUINDO                                                        */
/* ============================================================ */

export async function executeGetProfileFollowing(
  sql: Sql,
  currentUserId: string | null,
  options?: { page?: number; limit?: number },
  socialSqlOverride?: Sql,
  profileSqlOverride?: Sql,
): Promise<PaginatedProfileUsers> {
  if (!currentUserId) {
    return {
      items: [],
      total: 0,
      page: 1,
      limit: 20,
      totalPages: 1,
      hasMore: false,
    };
  }

  const safePage = Math.max(1, options?.page ?? 1);
  const safeLimit = Math.max(1, Math.min(100, options?.limit ?? 20));
  const offset = (safePage - 1) * safeLimit;

  const socialSql = socialSqlOverride ?? (await getSocialSql());
  const blockedSet = await getBlockedUserIds(socialSql, currentUserId);
  const blockedList = Array.from(blockedSet);

  // SOCIAL: Contagem e IDs paginados de quem o usuário segue
  const [total, followingRows] = await Promise.all([
    socialCountFollowing(socialSql, currentUserId, blockedList),
    socialGetFollowingIds(socialSql, currentUserId, blockedList, safeLimit, offset),
  ]);

  if (followingRows.length === 0) {
    const totalPages = Math.ceil(total / safeLimit) || 1;
    return {
      items: [],
      total,
      page: safePage,
      limit: safeLimit,
      totalPages,
      hasMore: safePage < totalPages,
    };
  }

  const followingIds = followingRows.map((r) => r.followingId);

  // 3. CORE + PROFILE: Hidratar perfis cadastrais e identidade visual
  // 4. SOCIAL: Verificar se esses usuários seguem de volta o visitante
  const [profilesMap, followsViewerSet] = await Promise.all([
    hydrateProfilesFromCore(sql, followingIds, profileSqlOverride),
    socialFilterFollowersSet(socialSql, currentUserId, followingIds),
  ]);

  const items: ProfileUser[] = followingRows.map((row) => {
    const profile = profilesMap.get(row.followingId);
    return {
      userId: row.followingId,
      nick: profile?.nick || row.followingId,
      name: profile?.name || "Usuário",
      image: profile?.image || null,
      isFollowing: true,
      hasPendingRequest: false,
      isVerified: Boolean(profile?.isVerified),
      verifiedBlue: Boolean(profile?.verifiedBlue),
      followsOpenProfile: followsViewerSet.has(row.followingId),
      followsViewer: followsViewerSet.has(row.followingId),
      allowFollowers: profile?.allowFollowers ?? true,
    };
  });

  const totalPages = Math.ceil(total / safeLimit) || 1;

  return {
    items,
    total,
    page: safePage,
    limit: safeLimit,
    totalPages,
    hasMore: safePage < totalPages,
  };
}

export const getProfileFollowing =
  createServerFn({
    method: "GET",
  })
    .middleware([authMiddleware])
    .validator((d?: { page?: number; limit?: number }) => d)
    .handler(async ({
      context,
      data,
    }): Promise<PaginatedProfileUsers> => {
      const sql = await getCore2Sql();
      return executeGetProfileFollowing(sql, context?.userId ?? null, data);
    });

/* ============================================================ */
/* MEUS COMENTÁRIOS                                               */
/* ============================================================ */

export async function executeGetComments(
  sql: Sql,
  targetUserId: string,
  viewerUserId: string | null,
  _isOwner: boolean,
  page = 1,
  limit = 15,
  commentsSqlOverride?: Sql,
  profileSqlOverride?: Sql,
  catalogSqlOverride?: Sql,
): Promise<ProfileCommentsResponse> {
  const safePage = Math.max(1, page);
  const safeLimit = Math.max(1, Math.min(50, limit));
  const offset = (safePage - 1) * safeLimit;
  const commentsSql = commentsSqlOverride ?? (await getCommentsSql());
  const profileSql = profileSqlOverride ?? (await getProfileSql());
  const catalogSql = catalogSqlOverride ?? (await getCatalogSql());

  const selectCommentsQuery = `
    SELECT
      c."id",
      c."animeId",
      c."episodeId",
      c."content",
      c."imageUrl",
      c."parentId",
      c."isSpoiler",
      c."createdAt",
      c."updatedAt",
      c."userId",
      (
        SELECT count(*)::int
        FROM "comment_like" cl
        WHERE cl."commentId" = c."id"
          AND (cl."type" = 'like' OR cl."type" IS NULL)
      ) AS "likes",
      CASE
        WHEN $2::text IS NOT NULL THEN
          EXISTS (
            SELECT 1
            FROM "comment_like" cl2
            WHERE cl2."commentId" = c."id"
              AND cl2."userId" = $2
              AND (cl2."type" = 'like' OR cl2."type" IS NULL)
          )
        ELSE false
      END AS "liked"
    FROM "comment" c
    WHERE c."userId" = $1
    ORDER BY c."createdAt" DESC, c."id" DESC
    LIMIT $3 OFFSET $4
  `;

  const [countRows, rawRows] = await Promise.all([
    commentsSql.query<{ total: number }>(
      `SELECT count(*)::int as total FROM "comment" WHERE "userId" = $1`,
      [targetUserId],
    ),
    commentsSql.query<{
      id: string;
      animeId: string;
      episodeId: string;
      content: string;
      imageUrl: string | null;
      parentId: string | null;
      isSpoiler: boolean;
      createdAt: Date | string;
      updatedAt: Date | string;
      userId: string;
      likes: number;
      liked: boolean;
    }>(selectCommentsQuery, [targetUserId, viewerUserId, safeLimit, offset]),
  ]);

  const distinctAnimeIds = Array.from(
    new Set(rawRows.map((r) => r.animeId).filter(Boolean)),
  );

  const [authorRows, catalogRows, trackingRows] =
    rawRows.length > 0
      ? await Promise.all([
          sql.query<{ id: string; name: string | null; image: string | null }>(
            `SELECT u."id", COALESCE(u."name", 'Usuário') AS "name", u."image"
             FROM "user" u
             WHERE u."id" = $1
             LIMIT 1;`,
            [targetUserId],
          ),
          distinctAnimeIds.length > 0
            ? catalogSql.query<{ id: string; title: string; cover: string | null }>(
                `SELECT "id", "title", "cover"
                 FROM "catalog_anime"
                 WHERE "id" = ANY($1::text[])
                   AND "archived_at" IS NULL;`,
                [distinctAnimeIds],
              )
            : Promise.resolve([] as Array<{ id: string; title: string; cover: string | null }>),
          distinctAnimeIds.length > 0
            ? profileSql.query<{
                animeId: string;
                snapshotTitle: string | null;
                snapshotCover: string | null;
              }>(
                `SELECT
                   "animeId",
                   "animeSnapshot"->>'title' AS "snapshotTitle",
                   "animeSnapshot"->>'cover' AS "snapshotCover"
                 FROM "user_anime_tracking"
                 WHERE "userId" = $1
                   AND "animeId" = ANY($2::text[]);`,
                [targetUserId, distinctAnimeIds],
              )
            : Promise.resolve(
                [] as Array<{
                  animeId: string;
                  snapshotTitle: string | null;
                  snapshotCover: string | null;
                }>,
              ),
        ])
      : [
          [] as Array<{ id: string; name: string | null; image: string | null }>,
          [] as Array<{ id: string; title: string; cover: string | null }>,
          [] as Array<{
            animeId: string;
            snapshotTitle: string | null;
            snapshotCover: string | null;
          }>,
        ];

  const author = authorRows[0];
  const userName = author?.name || "Usuário";
  const userImage = author?.image || null;

  const catalogById = new Map(catalogRows.map((c) => [c.id, c]));
  const snapshotByAnimeId = new Map(trackingRows.map((t) => [t.animeId, t]));

  const missingCommentAnimeIds = distinctAnimeIds.filter((id) => !catalogById.has(id));
  const commentMetaMap =
    missingCommentAnimeIds.length > 0
      ? await resolveCatalogMetadataMap(catalogSql, missingCommentAnimeIds)
      : new Map();

  const total = Number(countRows[0]?.total || 0);
  const totalPages = Math.ceil(total / safeLimit) || 1;

  const items: MyProfileComment[] = rawRows.map((comment) => {
    const cat = catalogById.get(comment.animeId);
    const snap = snapshotByAnimeId.get(comment.animeId);
    const resolvedMeta = !cat ? commentMetaMap.get(comment.animeId) : undefined;

    let animeTitle =
      cat?.title ||
      resolvedMeta?.title ||
      snap?.snapshotTitle ||
      "Anime indisponível";
    let animeCover = cat?.cover || snap?.snapshotCover || null;
    if (resolvedMeta?.cover && !cat) {
      animeCover = resolvedMeta.cover;
    }

    if (animeTitle === "Anime indisponível" || !animeTitle) {
      const fallback = FALLBACK_ANIMES.find((a) => a.id === comment.animeId);
      if (fallback) {
        animeTitle =
          fallback.titles?.romaji ||
          fallback.titles?.english ||
          fallback.titles?.native ||
          animeTitle;
        animeCover = fallback.cover || animeCover;
      }
    }

    return {
      ...comment,
      userName,
      userImage,
      animeId: resolvedMeta?.isActive ? resolvedMeta.canonicalId : comment.animeId,
      createdAt:
        comment.createdAt instanceof Date
          ? comment.createdAt.toISOString()
          : String(comment.createdAt),
      updatedAt:
        comment.updatedAt instanceof Date
          ? comment.updatedAt.toISOString()
          : String(comment.updatedAt),
      likes: Number(comment.likes ?? 0) || 0,
      liked: Boolean(comment.liked),
      animeTitle,
      animeCover,
      imageUrl: comment.imageUrl || null,
    };
  });

  return {
    items,
    total,
    page: safePage,
    limit: safeLimit,
    totalPages,
    hasMore: safePage < totalPages,
  };
}

export const getMyComments = createServerFn({
  method: "GET",
})
  .middleware([authMiddleware])
  .validator((d?: { page?: number; limit?: number }) => d)
  .handler(async ({ context, data }) => {
    const [sql, commentsSql, profileSql, catalogSql] = await Promise.all([
      getCore2Sql(), getCommentsSql(), getProfileSql(), getCatalogSql(),
    ]);
    return executeGetComments(
      sql,
      context.userId,
      context.userId,
      true,
      data?.page ?? 1,
      data?.limit ?? 15,
      commentsSql,
      profileSql,
      catalogSql,
    );
  });

/* ============================================================ */
/* COMENTÁRIOS DO PERFIL PÚBLICO                                  */
/* ============================================================ */

export const getPublicComments = createServerFn({
  method: "GET",
})
  .middleware([optionalAuthMiddleware])
  .validator((d: { userId: string; page?: number; limit?: number }) => d)
  .handler(async ({ context, data }) => {
    const viewerUserId = context?.userId ?? null;
    const userId = (data?.userId || "").trim();
    if (!userId) {
      throw new Error("Usuário não informado.");
    }

    const [sql, commentsSql, profileSql, catalogSql] = await Promise.all([
      getCore2Sql(), getCommentsSql(), getProfileSql(), getCatalogSql(),
    ]);
    const privacy = await evaluateUserPrivacy(sql, userId, viewerUserId, undefined, undefined, profileSql);
    if (!privacy.canViewComments) {
      throw new Error("Os comentários deste perfil são privados.");
    }

    return executeGetComments(
      sql,
      userId,
      viewerUserId,
      privacy.isOwner,
      data?.page ?? 1,
      data?.limit ?? 15,
      commentsSql,
      profileSql,
      catalogSql,
    );
  });

/* ============================================================ */
/* FEED DE ATIVIDADES REAIS DO PERFIL (ETAPA 11)                */
/* ============================================================ */

export async function executeGetUserActivities(
  sql: Sql,
  targetUserId: string,
  permissionsOrIsOwner:
    | boolean
    | {
        isOwner: boolean;
        canViewLists?: boolean;
        canViewFavorites?: boolean;
      },
  page = 1,
  limit = 15,
  options?: {
    includeCount?: boolean;
    preview?: boolean;
    cursor?: string;
    catalogSqlOverride?: Sql;
  },
): Promise<UserActivitiesResponse> {
  const isOwner = typeof permissionsOrIsOwner === "boolean"
    ? permissionsOrIsOwner
    : Boolean(permissionsOrIsOwner.isOwner);
  const canViewLists = typeof permissionsOrIsOwner === "boolean"
    ? permissionsOrIsOwner
    : Boolean(permissionsOrIsOwner.canViewLists ?? isOwner);
  const canViewFavorites = typeof permissionsOrIsOwner === "boolean"
    ? permissionsOrIsOwner
    : Boolean(permissionsOrIsOwner.canViewFavorites ?? isOwner);

  const profileSql = sql;
  const catalogSql = options?.catalogSqlOverride ?? (await getCatalogSql());
  const safePage = Math.max(1, page);
  const safeLimit = Math.max(1, Math.min(50, limit));
  const offset = (safePage - 1) * safeLimit;
  const cursorParts = options?.cursor?.split("_") ?? [];
  const cursorCreatedAt = cursorParts.length >= 2 ? cursorParts[0] : null;
  const cursorId = cursorParts.length >= 2 ? cursorParts.slice(1).join("_") : null;
  const branchLimit = cursorCreatedAt ? safeLimit : offset + safeLimit;

  type ActivityRow = {
    id: string;
    type: ActivityType;
    createdAt: Date | string;
    resourceId: string;
    resourceType: UserActivityItem["resourceType"];
    rawTitle: string | null;
    rawCover: string | null;
    animeSnapshot: unknown;
    metadata: Record<string, unknown>;
    description: string;
    listTitle?: string | null;
  };
  const cursorParams = [targetUserId, branchLimit, cursorCreatedAt, cursorId] as const;

  const [watchedRows, trackingRows, favoriteRows, listRows, listItemRows] = await Promise.all([
    profileSql.query<{
      id: string; createdAt: Date | string; animeId: string; episodeId: string;
      episodeNumber: number; origin: string; status: string | null;
      animeSnapshot: unknown;
    }>(
      `SELECT
         'watched:' || uwe."animeId" || ':' || uwe."episodeId" || ':' ||
           to_char(uwe."watchedAt" at time zone 'UTC', 'YYYYMMDDHH24MISSMS') AS id,
         uwe."watchedAt" AS "createdAt", uwe."animeId", uwe."episodeId",
         uwe."episodeNumber", uwe."origin", uat."status", uat."animeSnapshot"
       FROM "user_watched_episode" uwe
       LEFT JOIN "user_anime_tracking" uat
         ON uat."userId" = uwe."userId" AND uat."animeId" = uwe."animeId"
       WHERE uwe."userId" = $1
         AND (
           uwe."origin" = 'playback'
           OR NOT EXISTS (
             SELECT 1 FROM "user_anime_tracking" uat_chk
             WHERE uat_chk."userId" = uwe."userId"
               AND uat_chk."animeId" = uwe."animeId"
               AND (
                 (uat_chk."episodesWatched" = uwe."episodeNumber" AND abs(extract(epoch from (uat_chk."updatedAt" - uwe."watchedAt"))) < 10)
                 OR (uat_chk."episodesWatched" = uwe."episodeNumber" AND abs(extract(epoch from (uat_chk."createdAt" - uwe."watchedAt"))) < 10)
               )
           )
         )
         AND ($3::timestamptz IS NULL OR uwe."watchedAt" < $3::timestamptz
           OR (uwe."watchedAt" = $3::timestamptz AND
             ('watched:' || uwe."animeId" || ':' || uwe."episodeId" || ':' ||
              to_char(uwe."watchedAt" at time zone 'UTC', 'YYYYMMDDHH24MISSMS')) < $4::text))
       ORDER BY uwe."watchedAt" DESC, id DESC
       LIMIT $2`,
      cursorParams,
    ),
    canViewLists ? profileSql.query<{
      id: string; createdAt: Date | string; animeId: string; status: TrackingStatus;
      score: number | string | null; episodesWatched: number; animeSnapshot: unknown;
    }>(
      `SELECT 'tracking_add:' || "animeId" || ':' ||
          to_char("createdAt" at time zone 'UTC', 'YYYYMMDDHH24MISSMS') AS id,
         "createdAt", "animeId", "status", "score", "episodesWatched", "animeSnapshot"
       FROM "user_anime_tracking"
       WHERE "userId" = $1
         AND ($3::timestamptz IS NULL OR "createdAt" < $3::timestamptz
           OR ("createdAt" = $3::timestamptz AND
             ('tracking_add:' || "animeId" || ':' ||
              to_char("createdAt" at time zone 'UTC', 'YYYYMMDDHH24MISSMS')) < $4::text))
       ORDER BY "createdAt" DESC, id DESC LIMIT $2`,
      cursorParams,
    ) : Promise.resolve([] as Array<{
      id: string; createdAt: Date | string; animeId: string; status: TrackingStatus;
      score: number | string | null; episodesWatched: number; animeSnapshot: unknown;
    }>),
    canViewFavorites ? profileSql.query<{
      id: string; createdAt: Date | string; targetType: FavoriteTargetType;
      targetId: string; animeSnapshot: unknown;
    }>(
      `SELECT 'fav:' || "id" AS id, "createdAt", "targetType",
         COALESCE("animeId", "characterId", "studioId", "companyId", "personId") AS "targetId",
         "animeSnapshot"
       FROM "user_favorite"
       WHERE "userId" = $1
         AND ($3::timestamptz IS NULL OR "createdAt" < $3::timestamptz
           OR ("createdAt" = $3::timestamptz AND ('fav:' || "id") < $4::text))
       ORDER BY "createdAt" DESC, id DESC LIMIT $2`,
      cursorParams,
    ) : Promise.resolve([] as Array<{
      id: string; createdAt: Date | string; targetType: FavoriteTargetType;
      targetId: string; animeSnapshot: unknown;
    }>),
    canViewLists ? profileSql.query<{
      id: string; createdAt: Date | string; title: string; isPublic: boolean;
    }>(
      `SELECT 'list_create:' || "id" AS id, "createdAt", "title", "isPublic"
       FROM "user_custom_list"
       WHERE "userId" = $1 AND ($2::boolean = true OR "isPublic" = true)
         AND ($3::timestamptz IS NULL OR "createdAt" < $3::timestamptz
           OR ("createdAt" = $3::timestamptz AND ('list_create:' || "id") < $4::text))
       ORDER BY "createdAt" DESC, id DESC LIMIT $5`,
      [targetUserId, isOwner, cursorCreatedAt, cursorId, branchLimit],
    ) : Promise.resolve([] as Array<{
      id: string; createdAt: Date | string; title: string; isPublic: boolean;
    }>),
    canViewLists ? profileSql.query<{
      id: string; createdAt: Date | string; listId: string; listTitle: string;
      isPublic: boolean; animeId: string; animeSnapshot: unknown;
    }>(
      `SELECT 'list_item:' || ucli."listId" || ':' || ucli."animeId" AS id,
         ucli."addedAt" AS "createdAt", ucli."listId", ucl."title" AS "listTitle",
         ucl."isPublic", ucli."animeId", ucli."animeSnapshot"
       FROM "user_custom_list_item" ucli
       INNER JOIN "user_custom_list" ucl ON ucl."id" = ucli."listId"
       WHERE ucl."userId" = $1 AND ($2::boolean = true OR ucl."isPublic" = true)
         AND ($3::timestamptz IS NULL OR ucli."addedAt" < $3::timestamptz
           OR (ucli."addedAt" = $3::timestamptz AND
             ('list_item:' || ucli."listId" || ':' || ucli."animeId") < $4::text))
       ORDER BY ucli."addedAt" DESC, id DESC LIMIT $5`,
      [targetUserId, isOwner, cursorCreatedAt, cursorId, branchLimit],
    ) : Promise.resolve([] as Array<{
      id: string; createdAt: Date | string; listId: string; listTitle: string;
      isPublic: boolean; animeId: string; animeSnapshot: unknown;
    }>),
  ]);

  const parseSnapshot = (value: unknown): Record<string, unknown> => {
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
    if (typeof value === "string") {
      try {
        const parsed = JSON.parse(value);
        return parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : {};
      } catch { return {}; }
    }
    return {};
  };
  const rawEvents: ActivityRow[] = [];
  for (const row of watchedRows) {
    const snapshot = parseSnapshot(row.animeSnapshot);
    rawEvents.push({
      id: row.id, type: "watched_episode", createdAt: row.createdAt,
      resourceId: row.animeId, resourceType: "anime",
      rawTitle: typeof snapshot.title === "string" ? snapshot.title : null,
      rawCover: typeof snapshot.cover === "string" ? snapshot.cover : null,
      animeSnapshot: snapshot,
      metadata: {episodeId:row.episodeId,episodeNumber:Number(row.episodeNumber),origin:row.origin,...(isOwner ? {status:row.status ?? undefined} : {})},
      description: "",
    });
  }
  for (const row of trackingRows) {
    const snapshot = parseSnapshot(row.animeSnapshot);
    const title = typeof snapshot.title === "string" ? snapshot.title : "o anime";
    const ep = Number(row.episodesWatched) || 0;
    const description = row.status === "completed"
      ? (ep > 0 ? `Completou ${title} no episódio ${ep}.` : `Completou ${title}.`)
      : row.status === "on_hold"
        ? (ep > 0 ? `Colocou ${title} em espera no episódio ${ep}.` : `Colocou ${title} em espera.`)
        : row.status === "dropped"
          ? (ep > 0 ? `Abandonou ${title} no episódio ${ep}.` : `Abandonou ${title}.`)
          : row.status === "watching"
            ? (ep > 0 ? `Atualizou o progresso de ${title} para o episódio ${ep}.` : `Começou a assistir ${title}.`)
            : row.status === "planning" ? `Adicionou ${title} à lista de interesse.` : `Atualizou acompanhamento de ${title}.`;
    rawEvents.push({
      id:row.id,type:"tracking_added",createdAt:row.createdAt,resourceId:row.animeId,
      resourceType:"anime",rawTitle:typeof snapshot.title === "string" ? snapshot.title : null,
      rawCover:typeof snapshot.cover === "string" ? snapshot.cover : null,animeSnapshot:snapshot,
      metadata:{status:row.status,score:row.score === null ? null : Number(row.score),episodeNumber:ep,episodesWatched:ep},
      description,
    });
  }
  for (const row of favoriteRows) {
    const snapshot = parseSnapshot(row.animeSnapshot);
    const label = row.targetType === "anime" ? "anime" : row.targetType === "character" ? "personagem" : row.targetType === "studio" ? "estúdio" : row.targetType === "company" ? "produtora" : "pessoa";
    rawEvents.push({
      id:row.id,type:"favorite_added",createdAt:row.createdAt,resourceId:row.targetId,
      resourceType:row.targetType,rawTitle:typeof snapshot.title === "string" ? snapshot.title : typeof snapshot.name === "string" ? snapshot.name : null,
      rawCover:typeof snapshot.cover === "string" ? snapshot.cover : typeof snapshot.imageUrl === "string" ? snapshot.imageUrl : null,
      animeSnapshot:snapshot,metadata:{targetType:row.targetType},description:`Adicionou ${label} aos favoritos`,
    });
  }
  for (const row of listRows) {
    rawEvents.push({
      id:row.id,type:"list_created",createdAt:row.createdAt,resourceId:row.id.replace(/^list_create:/,""),
      resourceType:"list",rawTitle:row.title,rawCover:null,animeSnapshot:{},
      metadata:{listId:row.id.replace(/^list_create:/,""),isPublic:row.isPublic},
      description:`Criou a lista "${row.title}"`,
    });
  }
  for (const row of listItemRows) {
    const snapshot = parseSnapshot(row.animeSnapshot);
    rawEvents.push({
      id:row.id,type:"list_item_added",createdAt:row.createdAt,resourceId:row.animeId,
      resourceType:"anime",rawTitle:typeof snapshot.title === "string" ? snapshot.title : null,
      rawCover:typeof snapshot.cover === "string" ? snapshot.cover : null,animeSnapshot:snapshot,
      metadata:{listId:row.listId,listTitle:row.listTitle},
      description:`Adicionou à lista "${row.listTitle}"`,listTitle:row.listTitle,
    });
  }

  rawEvents.sort((a,b) => {
    const dateDiff = (Date.parse(String(b.createdAt)) || 0) - (Date.parse(String(a.createdAt)) || 0);
    return dateDiff || b.id.localeCompare(a.id);
  });
  const selectedEvents = rawEvents.slice(cursorCreatedAt ? 0 : offset, (cursorCreatedAt ? 0 : offset) + safeLimit);

  const animeIds = Array.from(new Set(selectedEvents.filter(e => e.resourceType === "anime").map(e => e.resourceId)));
  const animeMetaMap = animeIds.length ? await resolveCatalogMetadataMap(catalogSql, animeIds) : new Map();
  const entityIds = {
    character:selectedEvents.filter(e => e.resourceType === "character").map(e => e.resourceId),
    studio:selectedEvents.filter(e => e.resourceType === "studio").map(e => e.resourceId),
    company:selectedEvents.filter(e => e.resourceType === "company").map(e => e.resourceId),
    person:selectedEvents.filter(e => e.resourceType === "person").map(e => e.resourceId),
  };
  const [characterRows, studioRows, companyRows, personRows] = await Promise.all([
    entityIds.character.length ? catalogSql.query<{id:string;name:string;imageUrl:string|null}>(`SELECT "id","name","imageUrl" FROM "catalog_character" WHERE "id"=ANY($1::text[])`,[entityIds.character]) : [],
    entityIds.studio.length ? catalogSql.query<{id:string;name:string;logoUrl:string|null}>(`SELECT "id","name","logoUrl" FROM "catalog_studio" WHERE "id"=ANY($1::text[])`,[entityIds.studio]) : [],
    entityIds.company.length ? catalogSql.query<{id:string;name:string;logoUrl:string|null}>(`SELECT "id","name","logoUrl" FROM "catalog_company" WHERE "id"=ANY($1::text[])`,[entityIds.company]) : [],
    entityIds.person.length ? catalogSql.query<{id:string;name:string;imageUrl:string|null}>(`SELECT "id","name","imageUrl" FROM "catalog_person" WHERE "id"=ANY($1::text[])`,[entityIds.person]) : [],
  ]);
  const entityMap = new Map<string,{name:string;image:string|null}>();
  for (const row of characterRows) entityMap.set(`character:${row.id}`,{name:row.name,image:row.imageUrl});
  for (const row of studioRows) entityMap.set(`studio:${row.id}`,{name:row.name,image:row.logoUrl});
  for (const row of companyRows) entityMap.set(`company:${row.id}`,{name:row.name,image:row.logoUrl});
  for (const row of personRows) entityMap.set(`person:${row.id}`,{name:row.name,image:row.imageUrl});

  const items: UserActivityItem[] = selectedEvents.map(event => {
    const meta = event.resourceType === "anime" ? animeMetaMap.get(event.resourceId) : undefined;
    const entity = entityMap.get(`${event.resourceType}:${event.resourceId}`);
    let resourceTitle = meta?.title || entity?.name || event.rawTitle || "Item";
    let resourceCover = meta?.cover || entity?.image || event.rawCover || null;
    let resourceId = event.resourceId;
    if (event.resourceType === "anime" && meta?.isActive) resourceId = meta.canonicalId;
    if (event.resourceType === "studio") {
      resourceCover = resolveStudioProfileImage({id:resourceId,name:resourceTitle,dbLogoUrl:resourceCover}).src;
    }
    if (event.type === "watched_episode" && resourceTitle) {
      const episodeNumber = Number(event.metadata.episodeNumber) || 0;
      event.description = `Atualizou o progresso de ${resourceTitle} para o episódio ${episodeNumber}.`;
    } else if (event.type === "tracking_added" && event.description) {
      event.description = event.description.replace(event.rawTitle || "o anime", resourceTitle);
    }
    return {
      id:event.id,type:event.type,createdAt:event.createdAt instanceof Date ? event.createdAt.toISOString() : String(event.createdAt),
      description:event.description,resourceId,resourceTitle,resourceCover,resourceType:event.resourceType,
      metadata:event.metadata as UserActivityItem["metadata"],
    };
  });

  let total: number;
  const shouldSkipCount = Boolean(options?.preview) || options?.includeCount === false ||
    Boolean(cursorCreatedAt) || (safePage === 1 && items.length < safeLimit);
  if (shouldSkipCount) {
    total = items.length;
  } else {
    const countRows = await profileSql.query<{
      watched: number; tracking: number; favorites: number; lists: number; listItems: number;
    }>(
      `SELECT
        (SELECT count(*)::int FROM "user_watched_episode" uwe
         WHERE uwe."userId"=$1 AND (uwe."origin"='playback' OR NOT EXISTS (
           SELECT 1 FROM "user_anime_tracking" uat
           WHERE uat."userId"=uwe."userId" AND uat."animeId"=uwe."animeId"
             AND ((uat."episodesWatched"=uwe."episodeNumber" AND abs(extract(epoch from (uat."updatedAt"-uwe."watchedAt"))) < 10)
               OR (uat."episodesWatched"=uwe."episodeNumber" AND abs(extract(epoch from (uat."createdAt"-uwe."watchedAt"))) < 10))
         ))) AS watched,
        (SELECT count(*)::int FROM "user_anime_tracking" WHERE "userId"=$1 AND $3::boolean) AS tracking,
        (SELECT count(*)::int FROM "user_favorite" WHERE "userId"=$1 AND $4::boolean) AS favorites,
        (SELECT count(*)::int FROM "user_custom_list" WHERE "userId"=$1 AND $3::boolean AND ($2::boolean OR "isPublic"=true)) AS lists,
        (SELECT count(*)::int FROM "user_custom_list_item" i INNER JOIN "user_custom_list" l ON l."id"=i."listId"
         WHERE l."userId"=$1 AND $3::boolean AND ($2::boolean OR l."isPublic"=true)) AS "listItems"`,
      [targetUserId,isOwner,canViewLists,canViewFavorites],
    );
    const count = countRows[0];
    total = Number(count?.watched ?? 0) + Number(count?.tracking ?? 0) + Number(count?.favorites ?? 0) + Number(count?.lists ?? 0) + Number(count?.listItems ?? 0);
  }
  const totalPages = Math.ceil(total / safeLimit) || 1;
  const hasMore = cursorCreatedAt ? items.length >= safeLimit : safePage < totalPages || items.length >= safeLimit;
  const lastItem = items[items.length - 1];
  const nextCursor = lastItem && items.length >= safeLimit ? `${lastItem.createdAt}_${lastItem.id}` : null;
  return {items,total,page:safePage,limit:safeLimit,totalPages,hasMore,nextCursor};
}

export const getMyActivities = createServerFn({
  method: "GET",
})
  .middleware([authMiddleware])
  .validator((d?: { page?: number; limit?: number; includeCount?: boolean; preview?: boolean; cursor?: string }) => d)
  .handler(async ({ context, data }) => {
    const [profileSql, catalogSql] = await Promise.all([getProfileSql(), getCatalogSql()]);
    return executeGetUserActivities(
      profileSql,
      context.userId,
      {
        isOwner: true,
        canViewLists: true,
        canViewFavorites: true,
      },
      data?.page ?? 1,
      data?.limit ?? 15,
      {
        includeCount: data?.includeCount,
        preview: data?.preview,
        cursor: data?.cursor,
        catalogSqlOverride: catalogSql,
      },
    );
  });

export const getPublicActivities = createServerFn({
  method: "GET",
})
  .middleware([optionalAuthMiddleware])
  .validator((d: { userId: string; page?: number; limit?: number; includeCount?: boolean; preview?: boolean; cursor?: string }) => d)
  .handler(async ({ context, data }) => {
    const viewerUserId = context?.userId ?? null;
    const userId = (data?.userId || "").trim();
    if (!userId) {
      throw new Error("Usuário não informado.");
    }

    const [core2Sql, profileSql, catalogSql] = await Promise.all([
      getCore2Sql(), getProfileSql(), getCatalogSql(),
    ]);
    const privacy = await evaluateUserPrivacy(core2Sql, userId, viewerUserId, undefined, undefined, profileSql);
    if (!privacy.canViewHistory) {
      throw new Error("A atividade deste perfil é privada.");
    }

    return executeGetUserActivities(
      profileSql,
      userId,
      {
        isOwner: privacy.isOwner,
        canViewLists: privacy.canViewLists,
        canViewFavorites: privacy.canViewFavorites,
      },
      data?.page ?? 1,
      data?.limit ?? 15,
      {
        includeCount: data?.includeCount,
        preview: data?.preview,
        cursor: data?.cursor,
        catalogSqlOverride: catalogSql,
      },
    );
  });

/* ============================================================ */
/* SEGUIDORES E SEGUINDO PÚBLICOS COM CONTROLE DE PRIVACIDADE    */
/* ============================================================ */

export async function executeGetPublicProfileFollowers(
  sql: Sql,
  targetUserId: string,
  viewerUserId: string | null,
  options?: { page?: number; limit?: number },
  socialSqlOverride?: Sql,
  profileSqlOverride?: Sql,
) {
  const privacy = await evaluateUserPrivacy(
    sql,
    targetUserId,
    viewerUserId,
    undefined,
    socialSqlOverride,
    profileSqlOverride,
  );
  if (!privacy.canViewFollowers) {
    throw new Error("A lista de seguidores deste perfil é privada.");
  }

  const safePage = Math.max(1, options?.page ?? 1);
  const safeLimit = Math.max(1, Math.min(100, options?.limit ?? 20));
  const offset = (safePage - 1) * safeLimit;

  const socialSql = socialSqlOverride ?? (await getSocialSql());
  const [blockedSet, viewerBlockedSet] = await Promise.all([
    getMutualBlockedUserIds(socialSql, targetUserId, viewerUserId),
    viewerUserId ? getBlockedUserIds(socialSql, viewerUserId) : Promise.resolve(new Set<string>()),
  ]);
  const blockedList = Array.from(blockedSet);

  // SOCIAL: Contagem e IDs paginados dos seguidores
  const [total, followerRows] = await Promise.all([
    socialCountFollowers(socialSql, targetUserId, blockedList),
    socialGetFollowerIds(socialSql, targetUserId, blockedList, safeLimit, offset),
  ]);

  if (followerRows.length === 0) {
    const totalPages = Math.ceil(total / safeLimit) || 1;
    return Object.assign([], {
      items: [],
      total,
      page: safePage,
      limit: safeLimit,
      totalPages,
      hasMore: safePage < totalPages,
    });
  }

  const followerIds = followerRows.map((r) => r.followerId);

  // 3. CORE + PROFILE: Hidratar perfis cadastrais
  // 4. SOCIAL: Relações com o visitante
  const [profilesMap, followingSet, pendingReqSet, followsViewerSet] = await Promise.all([
    hydrateProfilesFromCore(sql, followerIds, profileSqlOverride),
    viewerUserId
      ? socialFilterFollowingSet(socialSql, viewerUserId, followerIds)
      : Promise.resolve(new Set<string>()),
    viewerUserId
      ? socialFilterPendingRequestsSet(socialSql, viewerUserId, followerIds)
      : Promise.resolve(new Set<string>()),
    viewerUserId
      ? socialFilterFollowersSet(socialSql, viewerUserId, followerIds)
      : Promise.resolve(new Set<string>()),
  ]);

  const items: ProfileUser[] = followerRows.map((r) => {
    const profile = profilesMap.get(r.followerId);
    const isBlocked = viewerBlockedSet.has(r.followerId);
    return {
      userId: r.followerId,
      nick: profile?.nick || r.followerId,
      name: profile?.name || "Usuário",
      image: profile?.image || null,
      isFollowing: isBlocked ? false : followingSet.has(r.followerId),
      hasPendingRequest: isBlocked ? false : pendingReqSet.has(r.followerId),
      isBlocked,
      isVerified: Boolean(profile?.isVerified),
      verifiedBlue: Boolean(profile?.verifiedBlue),
      followsOpenProfile: true,
      followsViewer: isBlocked ? false : followsViewerSet.has(r.followerId),
      allowFollowers: profile?.allowFollowers ?? true,
    };
  });

  const totalPages = Math.ceil(total / safeLimit) || 1;

  return Object.assign([...items], {
    items,
    total,
    page: safePage,
    limit: safeLimit,
    totalPages,
    hasMore: safePage < totalPages,
  });
}

export const getPublicProfileFollowers =
  createServerFn({
    method: "GET",
  })
    .middleware([optionalAuthMiddleware])
    .validator((d: { userId: string; page?: number; limit?: number }) => d)
    .handler(async ({ context, data }): Promise<PaginatedProfileUsers> => {
      const viewerUserId = context?.userId ?? null;
      const targetUserId = (data?.userId || "").trim();
      if (!targetUserId) throw new Error("Usuário não informado.");

      const sql = await getCore2Sql();
      const res = await executeGetPublicProfileFollowers(sql, targetUserId, viewerUserId, {
        page: data?.page,
        limit: data?.limit,
      });

      return {
        items: res.items,
        total: res.total,
        page: res.page,
        limit: res.limit,
        totalPages: res.totalPages,
        hasMore: res.hasMore,
      };
    });

export async function executeGetPublicProfileFollowing(
  sql: Sql,
  targetUserId: string,
  viewerUserId: string | null,
  options?: { page?: number; limit?: number },
  socialSqlOverride?: Sql,
  profileSqlOverride?: Sql,
) {
  const privacy = await evaluateUserPrivacy(
    sql,
    targetUserId,
    viewerUserId,
    undefined,
    socialSqlOverride,
    profileSqlOverride,
  );
  if (!privacy.canViewFollowers) {
    throw new Error("A lista de seguidos deste perfil é privada.");
  }

  const safePage = Math.max(1, options?.page ?? 1);
  const safeLimit = Math.max(1, Math.min(100, options?.limit ?? 20));
  const offset = (safePage - 1) * safeLimit;

  const socialSql = socialSqlOverride ?? (await getSocialSql());
  const [blockedSet, viewerBlockedSet] = await Promise.all([
    getMutualBlockedUserIds(socialSql, targetUserId, viewerUserId),
    viewerUserId ? getBlockedUserIds(socialSql, viewerUserId) : Promise.resolve(new Set<string>()),
  ]);
  const blockedList = Array.from(blockedSet);

  // SOCIAL: Contagem e IDs paginados de quem target segue
  const [total, followingRows] = await Promise.all([
    socialCountFollowing(socialSql, targetUserId, blockedList),
    socialGetFollowingIds(socialSql, targetUserId, blockedList, safeLimit, offset),
  ]);

  if (followingRows.length === 0) {
    const totalPages = Math.ceil(total / safeLimit) || 1;
    return Object.assign([], {
      items: [],
      total,
      page: safePage,
      limit: safeLimit,
      totalPages,
      hasMore: safePage < totalPages,
    });
  }

  const followingIds = followingRows.map((r) => r.followingId);

  // 3. CORE + PROFILE: Hidratar perfis
  // 4. SOCIAL: Relações com o visitante e target
  const [profilesMap, followingSet, pendingReqSet, followsOpenProfileSet, followsViewerSet] =
    await Promise.all([
      hydrateProfilesFromCore(sql, followingIds, profileSqlOverride),
      viewerUserId
        ? socialFilterFollowingSet(socialSql, viewerUserId, followingIds)
        : Promise.resolve(new Set<string>()),
      viewerUserId
        ? socialFilterPendingRequestsSet(socialSql, viewerUserId, followingIds)
        : Promise.resolve(new Set<string>()),
      socialFilterFollowersSet(socialSql, targetUserId, followingIds),
      viewerUserId
        ? socialFilterFollowersSet(socialSql, viewerUserId, followingIds)
        : Promise.resolve(new Set<string>()),
    ]);

  const items: ProfileUser[] = followingRows.map((r) => {
    const profile = profilesMap.get(r.followingId);
    const isBlocked = viewerBlockedSet.has(r.followingId);
    return {
      userId: r.followingId,
      nick: profile?.nick || r.followingId,
      name: profile?.name || "Usuário",
      image: profile?.image || null,
      isFollowing: isBlocked ? false : followingSet.has(r.followingId),
      hasPendingRequest: isBlocked ? false : pendingReqSet.has(r.followingId),
      isBlocked,
      isVerified: Boolean(profile?.isVerified),
      verifiedBlue: Boolean(profile?.verifiedBlue),
      followsOpenProfile: followsOpenProfileSet.has(r.followingId),
      followsViewer: isBlocked ? false : followsViewerSet.has(r.followingId),
      allowFollowers: profile?.allowFollowers ?? true,
    };
  });

  const totalPages = Math.ceil(total / safeLimit) || 1;

  return Object.assign([...items], {
    items,
    total,
    page: safePage,
    limit: safeLimit,
    totalPages,
    hasMore: safePage < totalPages,
  });
}

export const getPublicProfileFollowing =
  createServerFn({
    method: "GET",
  })
    .middleware([optionalAuthMiddleware])
    .validator((d: { userId: string; page?: number; limit?: number }) => d)
    .handler(async ({ context, data }): Promise<PaginatedProfileUsers> => {
      const viewerUserId = context?.userId ?? null;
      const targetUserId = (data?.userId || "").trim();
      if (!targetUserId) throw new Error("Usuário não informado.");

      const sql = await getCore2Sql();
      const res = await executeGetPublicProfileFollowing(sql, targetUserId, viewerUserId, {
        page: data?.page,
        limit: data?.limit,
      });

      return {
        items: res.items,
        total: res.total,
        page: res.page,
        limit: res.limit,
        totalPages: res.totalPages,
        hasMore: res.hasMore,
      };
    });

/* ============================================================ */
/* ATUALIZAR PERFIL                                                */
/* ============================================================ */

export const updateProfileInputSchema = z.object({
  name: z
    .string()
    .trim()
    .max(50, "O Nome de exibição pode ter no máximo 50 caracteres.")
    .optional(),
  nick: z.string().trim().optional(),
  bio: z
    .string()
    .max(500, "A Biografia pode ter no máximo 500 caracteres.")
    .optional(),
  image: z.string().nullable().optional(),
  bannerUrl: z.string().nullable().optional(),
  favorites: z.array(z.string().trim()).max(20).optional(),
  accountType: z.enum(["public", "private"]).optional(),
  allowFollowers: z.boolean().optional(),
  privacyLists: z.enum(["public", "followers", "private"]).optional(),
  privacyFavorites: z.enum(["public", "followers", "private"]).optional(),
  privacyHistory: z.enum(["public", "followers", "private"]).optional(),
  privacyComments: z.enum(["public", "followers", "private"]).optional(),
  privacyFollowers: z.enum(["public", "followers", "private"]).optional(),
});

export type UpdateProfileInput = z.infer<typeof updateProfileInputSchema>;

export async function executeUpdateProfile(
  sql: Sql,
  userId: string,
  data: UpdateProfileInput,
  options?: {
    profileSqlOverride?: Sql;
    socialSqlOverride?: Sql;
    commentsSqlOverride?: Sql;
    onStage?: (stage: string) => void;
  },
): Promise<UserProfile> {
  options?.onStage?.("resolve_profile_database");
  const profileSql = await resolveProfileSql(options?.profileSqlOverride);

  // 1. Obter perfil (PROFILE) e usuário (CORE) existentes para preservar campos não modificados
  const [profileRows, userRows] = await Promise.all([
    profileSql<{
      nick: string | null;
      bio: string | null;
      favorites: string | null;
      displayName: string | null;
      avatarUrl: string | null;
      bannerUrl: string | null;
      accountType: string | null;
      allowFollowers: boolean | null;
      privacyLists: string | null;
      privacyFavorites: string | null;
      privacyHistory: string | null;
      privacyComments: string | null;
      privacyFollowers: string | null;
    }>`
      select
        "nick",
        "bio",
        "favorites",
        "displayName",
        "avatarUrl",
        "bannerUrl",
        "accountType",
        "allowFollowers",
        "privacyLists",
        "privacyFavorites",
        "privacyHistory",
        "privacyComments",
        "privacyFollowers"
      from "profile"
      where "userId" = ${userId}
      limit 1
    `.catch((error) => {
      console.error("[profile:update] Database stage failed", { stage: "read_profile_row" });
      throw error;
    }),
    sql<{
      name: string | null;
      email: string | null;
      image: string | null;
    }>`
      select "name", "email", "image"
      from "user"
      where "id" = ${userId}
      limit 1
    `.catch((error) => {
      console.error("[profile:update] Database stage failed", { stage: "read_core_user" });
      throw error;
    }),
  ]);

  const existingProfile = profileRows[0];
  const existingUser = userRows[0];

  // 2. Resolver Name (Nome de exibição):
  // Preserva se não informado ou se for string vazia; atualiza se válido
  let finalName = existingProfile?.displayName || existingUser?.name || "";
  if (typeof data.name === "string") {
    const trimmed = data.name.trim();
    if (trimmed.length > 0) {
      finalName = trimmed.slice(0, 50);
    }
  }

  // 3. Resolver Nick / Username:
  let finalNick = existingProfile?.nick || "";
  if (typeof data.nick === "string") {
    const normalized = normalizeNick(data.nick);
    if (normalized.length > 0) {
      if (!isValidNick(normalized)) {
        throw new Error(
          "O Username deve ter entre 3 e 30 caracteres e usar apenas letras, números ou _.",
        );
      }

      // Verificar se outro usuário já utiliza esse nick no banco PROFILE
      options?.onStage?.("check_nick_conflict");
      const conflict = await profileSql<{ userId: string }>`
        select "userId"
        from "profile"
        where lower("nick") = lower(${normalized})
          and "userId" <> ${userId}
        limit 1
      `;

      if (conflict.length > 0) {
        throw new Error(
          "Esse Username (@handle) já está em uso por outro usuário.",
        );
      }

      finalNick = normalized;
    }
  }

  if (!finalNick) {
    throw new Error("O Username é obrigatório.");
  }

  // 4. Resolver Bio:
  let finalBio = existingProfile?.bio || "";
  if (data.bio !== undefined) {
    finalBio =
      typeof data.bio === "string" ? data.bio.trim().slice(0, 500) : "";
  }

  // 5. Resolver Favorites / Tags:
  let finalFavorites = parseFavorites(existingProfile?.favorites);
  if (data.favorites !== undefined && Array.isArray(data.favorites)) {
    finalFavorites = data.favorites
      .map((item) => String(item).trim().slice(0, 100))
      .filter(Boolean)
      .slice(0, 20);
  }

  // 6. Resolver Avatar (image):
  const currentProfileAvatar =
    typeof existingProfile?.avatarUrl === "string" &&
    existingProfile.avatarUrl.trim() !== ""
      ? existingProfile.avatarUrl.trim()
      : null;
  const currentUserAvatar =
    typeof existingUser?.image === "string" &&
    existingUser.image.trim() !== ""
      ? existingUser.image.trim()
      : null;
  let finalAvatar: string | null =
    currentProfileAvatar ?? currentUserAvatar ?? null;
  if (data.image !== undefined) {
    if (
      data.image === null ||
      (typeof data.image === "string" && data.image.trim() === "")
    ) {
      finalAvatar = null;
    } else if (typeof data.image === "string") {
      const trimmed = data.image.trim();
      if (trimmed.startsWith("blob:")) {
        throw new Error("URLs temporárias 'blob:' não podem ser persistidas. Utilize o upload permanente.");
      }
      const isUnchangedLegacyAvatar =
        (currentProfileAvatar !== null && trimmed === currentProfileAvatar) ||
        (currentUserAvatar !== null && trimmed === currentUserAvatar);

      if (trimmed.startsWith("data:") && trimmed.length > 2048) {
        if (!isUnchangedLegacyAvatar) {
          throw new Error("Imagens em Base64 não podem ser gravadas diretamente no banco de dados. Utilize o upload para obter uma URL persistente.");
        }
        // Preserva o avatar legado inalterado sem bloquear a atualização de outros campos
        finalAvatar = currentProfileAvatar ?? currentUserAvatar ?? null;
      } else {
        finalAvatar = trimmed;
      }
    }
  }

  // 7. Resolver Banner (bannerUrl):
  const currentProfileBanner =
    typeof existingProfile?.bannerUrl === "string" &&
    existingProfile.bannerUrl.trim() !== ""
      ? existingProfile.bannerUrl.trim()
      : null;
  let finalBanner: string | null = currentProfileBanner;
  if (data.bannerUrl !== undefined) {
    if (
      data.bannerUrl === null ||
      (typeof data.bannerUrl === "string" && data.bannerUrl.trim() === "")
    ) {
      finalBanner = null;
    } else if (typeof data.bannerUrl === "string") {
      const trimmed = data.bannerUrl.trim();
      if (trimmed.startsWith("blob:")) {
        throw new Error("URLs temporárias 'blob:' não podem ser persistidas. Utilize o upload permanente.");
      }
      const isUnchangedLegacyBanner =
        currentProfileBanner !== null && trimmed === currentProfileBanner;

      if (trimmed.startsWith("data:") && trimmed.length > 2048) {
        if (!isUnchangedLegacyBanner) {
          throw new Error("Banners em Base64 não podem ser gravados diretamente no banco de dados. Utilize o upload para obter uma URL persistente.");
        }
        // Preserva o banner legado inalterado sem bloquear a atualização de outros campos
        finalBanner = currentProfileBanner;
      } else {
        finalBanner = trimmed;
      }
    }
  }

  // 8. Resolver Configurações de Privacidade
  let finalAccountType: AccountType =
    existingProfile?.accountType === "private" ? "private" : "public";
  if (data.accountType !== undefined) {
    finalAccountType = data.accountType;
  }

  let finalAllowFollowers: boolean = existingProfile?.allowFollowers ?? true;
  if (data.allowFollowers !== undefined) {
    finalAllowFollowers = Boolean(data.allowFollowers);
  }

  let finalPrivacyLists: SectionPrivacyLevel =
    (existingProfile?.privacyLists as SectionPrivacyLevel) || "public";
  if (data.privacyLists !== undefined) {
    finalPrivacyLists = data.privacyLists;
  }

  let finalPrivacyFavorites: SectionPrivacyLevel =
    (existingProfile?.privacyFavorites as SectionPrivacyLevel) || "public";
  if (data.privacyFavorites !== undefined) {
    finalPrivacyFavorites = data.privacyFavorites;
  }

  let finalPrivacyHistory: SectionPrivacyLevel =
    (existingProfile?.privacyHistory as SectionPrivacyLevel) || "public";
  if (data.privacyHistory !== undefined) {
    finalPrivacyHistory = data.privacyHistory;
  }

  let finalPrivacyComments: SectionPrivacyLevel =
    (existingProfile?.privacyComments as SectionPrivacyLevel) || "public";
  if (data.privacyComments !== undefined) {
    finalPrivacyComments = data.privacyComments;
  }

  let finalPrivacyFollowers: SectionPrivacyLevel =
    (existingProfile?.privacyFollowers as SectionPrivacyLevel) || "public";
  if (data.privacyFollowers !== undefined) {
    finalPrivacyFollowers = data.privacyFollowers;
  }

  // 9. Sincronizar na tabela "user" (CORE / Better Auth) para consistência no sistema
  options?.onStage?.("update_core_user");
  await sql`
    update "user"
    set
      "name" = ${finalName || "Membro"},
      "image" = ${finalAvatar},
      "updatedAt" = CURRENT_TIMESTAMP
    where "id" = ${userId}
  `;

  // 10. Salvar na tabela "profile" do banco PROFILE com upsert no userId autenticado
  options?.onStage?.("upsert_profile");
  await profileSql`
    insert into "profile" (
      "userId",
      "nick",
      "bio",
      "favorites",
      "displayName",
      "avatarUrl",
      "bannerUrl",
      "accountType",
      "allowFollowers",
      "privacyLists",
      "privacyFavorites",
      "privacyHistory",
      "privacyComments",
      "privacyFollowers"
    )
    values (
      ${userId},
      ${finalNick},
      ${finalBio},
      ${JSON.stringify(finalFavorites)},
      ${finalName},
      ${finalAvatar},
      ${finalBanner},
      ${finalAccountType},
      ${finalAllowFollowers},
      ${finalPrivacyLists},
      ${finalPrivacyFavorites},
      ${finalPrivacyHistory},
      ${finalPrivacyComments},
      ${finalPrivacyFollowers}
    )
    on conflict ("userId")
    do update set
      "nick" = excluded."nick",
      "bio" = excluded."bio",
      "favorites" = excluded."favorites",
      "displayName" = excluded."displayName",
      "avatarUrl" = excluded."avatarUrl",
      "bannerUrl" = excluded."bannerUrl",
      "accountType" = excluded."accountType",
      "allowFollowers" = excluded."allowFollowers",
      "privacyLists" = excluded."privacyLists",
      "privacyFavorites" = excluded."privacyFavorites",
      "privacyHistory" = excluded."privacyHistory",
      "privacyComments" = excluded."privacyComments",
      "privacyFollowers" = excluded."privacyFollowers",
      "updatedAt" = CURRENT_TIMESTAMP
  `;

  const replacedMediaUrls = Array.from(
    new Set(
      [
        currentProfileAvatar && currentProfileAvatar !== finalAvatar
          ? currentProfileAvatar
          : null,
        currentUserAvatar && currentUserAvatar !== finalAvatar
          ? currentUserAvatar
          : null,
        currentProfileBanner && currentProfileBanner !== finalBanner
          ? currentProfileBanner
          : null,
      ].filter((u): u is string => Boolean(u)),
    ),
  );
  if (replacedMediaUrls.length > 0) {
    options?.onStage?.("cleanup_replaced_media");
    try {
      const { deleteUnreferencedBlobsSafely } = await import(
        "@/lib/storage/blob-cleanup.server"
      );
      await deleteUnreferencedBlobsSafely(replacedMediaUrls, {
        core2Sql: sql,
        profileSql,
        reason: "profile_update",
      });
    } catch {
      // fail-open: falha na limpeza do Blob nunca bloqueia o salvamento do perfil
    }
  }

  // Consultas auxiliares nunca podem invalidar um salvamento já concluído.
  // O PROFILE e o CORE já foram persistidos acima; contagens de COMMENTS/SOCIAL
  // são apenas complementares e usam fallback com timeout.
  options?.onStage?.("load_comment_and_block_counts");
  const [commentCount, socialCounts] = await Promise.all([
    withProfileDependencyFallback(
      "COMMENTS",
      getSafeUserCommentCount(userId, options?.commentsSqlOverride),
      0,
    ),
    withProfileDependencyFallback(
      "SOCIAL",
      (async () => {
        options?.onStage?.("resolve_social_database");
        const socialSqlForBlocks =
          options?.socialSqlOverride ?? (await getSocialSql());
        const blockedSet = await getBlockedUserIds(socialSqlForBlocks, userId);
        const blockedList = Array.from(blockedSet);
        const [followersCount, followingCount] = await Promise.all([
          socialCountFollowers(socialSqlForBlocks, userId, blockedList),
          socialCountFollowing(socialSqlForBlocks, userId, blockedList),
        ]);
        return { followersCount, followingCount };
      })(),
      { followersCount: 0, followingCount: 0 },
    ),
  ]);
  const { followersCount, followingCount } = socialCounts;

  return {
    userId,
    name: finalName,
    email: existingUser?.email ?? "",
    image: finalAvatar,
    bannerUrl: finalBanner,
    nick: finalNick,
    bio: finalBio,
    favorites: finalFavorites,
    commentCount,
    followersCount,
    followingCount,
    accountType: finalAccountType,
    allowFollowers: finalAllowFollowers,
    privacyLists: finalPrivacyLists,
    privacyFavorites: finalPrivacyFavorites,
    privacyHistory: finalPrivacyHistory,
    privacyComments: finalPrivacyComments,
    privacyFollowers: finalPrivacyFollowers,
  } satisfies UserProfile;
}

export const updateProfile =
  createServerFn({
    method: "POST",
  })
    .middleware([authMiddleware])
    .validator((d: unknown) => updateProfileInputSchema.parse(d))
    .handler(async ({ context, data }): Promise<UserProfile> => {
      let stage = "resolve_core2_database";
      try {
        const sql = await getCore2Sql();
        stage = "execute_profile_update";
        const updated = await executeUpdateProfile(sql, context.userId, data, {
          onStage: (nextStage) => {
            stage = nextStage;
          },
        });
        if (!updated || typeof updated !== "object" || typeof updated.nick !== "string") {
          console.error("[profile:update] Invalid result from executeUpdateProfile", {
            resultType: updated === null ? "null" : typeof updated,
            hasNick: Boolean(updated && typeof updated === "object" && "nick" in updated),
          });
          throw new Error("O servidor não retornou os dados atualizados do perfil.");
        }
        return updated;
      } catch (error) {
        console.error("[profile:update] Server Function failed", {
          stage,
          errorName: error instanceof Error ? error.name : "UnknownError",
          errorMessage: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
    });

/* ============================================================ */
/* ETAPA 8 — SISTEMA DE SEGUIDORES E SOLICITAÇÕES              */
/* ============================================================ */

export const followTargetSchema = z.object({
  targetUserId: z.string().trim().min(1, "ID do usuário alvo é obrigatório"),
  operationId: socialOperationIdSchema.optional(),
});

export const followRequestActionSchema = z.object({
  requesterId: z.string().trim().min(1, "ID do solicitante é obrigatório"),
  operationId: socialOperationIdSchema.optional(),
});

/**
 * Lógica pura de seguir/solicitar (reutilizável em testes e em Server Functions).
 */
export async function executeFollowUser(
  sql: Sql,
  viewerId: string,
  targetId: string,
  socialSqlOverride?: Sql,
  operationId?: string,
  profileSqlOverride?: Sql,
) {
  const validatedOperationId = validateSocialOperationId(
    operationId,
    "operationId",
  );
  return socialFollowUser({
    viewerId,
    targetUserId: targetId,
    operationId: validatedOperationId,
    coreSqlOverride: sql,
    socialSqlOverride,
    profileSqlOverride,
  });
}

export async function executeUnfollowUser(
  sql: Sql,
  viewerId: string,
  targetId: string,
  socialSqlOverride?: Sql,
  operationId?: string,
) {
  const validatedOperationId = validateSocialOperationId(
    operationId,
    "operationId",
  );
  return socialUnfollowUser({
    viewerId,
    targetUserId: targetId,
    operationId: validatedOperationId,
    coreSqlOverride: sql,
    socialSqlOverride,
  });
}

export async function executeCancelFollowRequest(
  sql: Sql,
  viewerId: string,
  targetId: string,
  socialSqlOverride?: Sql,
  operationId?: string,
) {
  const validatedOperationId = validateSocialOperationId(
    operationId,
    "operationId",
  );
  return socialCancelFollowRequest({
    viewerId,
    targetUserId: targetId,
    operationId: validatedOperationId,
    coreSqlOverride: sql,
    socialSqlOverride,
  });
}

export async function executeAcceptFollowRequest(
  sql: Sql,
  ownerId: string,
  requesterId: string,
  socialSqlOverride?: Sql,
  operationId?: string,
  profileSqlOverride?: Sql,
) {
  const validatedOperationId = validateSocialOperationId(
    operationId,
    "operationId",
  );
  return socialAcceptFollowRequest({
    ownerId,
    requesterId,
    operationId: validatedOperationId,
    coreSqlOverride: sql,
    socialSqlOverride,
    profileSqlOverride,
  });
}

export async function executeRejectFollowRequest(
  sql: Sql,
  ownerId: string,
  requesterId: string,
  socialSqlOverride?: Sql,
  operationId?: string,
) {
  const validatedOperationId = validateSocialOperationId(
    operationId,
    "operationId",
  );
  return socialRejectFollowRequest({
    ownerId,
    requesterId,
    operationId: validatedOperationId,
    coreSqlOverride: sql,
    socialSqlOverride,
  });
}


export async function executeGetUserRelationship(
  sql: Sql,
  viewerId: string | null,
  targetId: string,
  socialSqlOverride?: Sql,
  profileSqlOverride?: Sql,
): Promise<UserRelationship> {
  const isSelf = Boolean(viewerId && viewerId === targetId);

  const [targetUserRows, targetPrivacy] = await Promise.all([
    sql<{ id: string }>`
      select "id"
      from "user"
      where "id" = ${targetId}
      limit 1
    `,
    fetchProfilePrivacyByUserId(targetId, profileSqlOverride),
  ]);

  const targetUser = targetUserRows[0];
  if (!targetUser) {
    throw new Error("Usuário alvo não encontrado.");
  }

  const targetAccountType: AccountType = targetPrivacy.accountType;
  const targetAllowFollowers = targetPrivacy.allowFollowers;

  if (isSelf || !viewerId) {
    return {
      targetUserId: targetId,
      isSelf,
      isFollowing: false,
      isFollowedBy: false,
      hasPendingRequestFromViewer: false,
      hasPendingRequestToViewer: false,
      isBlocked: false,
      isBlockedByMe: false,
      isBlockedByTarget: false,
      targetAccountType,
      targetAllowFollowers,
      relationStatus: isSelf ? "self" : "none",
    };
  }

  // Bloqueio mútuo e direcional no SOCIAL
  const relationshipSocialSql = socialSqlOverride ?? (await getSocialSql());
  const blockRows = await relationshipSocialSql<{
    isBlockedByMe: boolean;
    isBlockedByTarget: boolean;
  }>`
    select
      exists (
        select 1 from "social_block_fences"
        where "blockerId" = ${viewerId} and "blockedId" = ${targetId}
          and "active" = true
      ) as "isBlockedByMe",
      exists (
        select 1 from "social_block_fences"
        where "blockerId" = ${targetId} and "blockedId" = ${viewerId}
          and "active" = true
      ) as "isBlockedByTarget"
  `;
  const isBlockedByMe = Boolean(blockRows[0]?.isBlockedByMe);
  const isBlockedByTarget = Boolean(blockRows[0]?.isBlockedByTarget);
  const isBlocked = isBlockedByMe || isBlockedByTarget;

  // Se houver bloqueio mútuo, nenhum vínculo ou solicitação pode estar ativo
  if (isBlocked) {
    return {
      targetUserId: targetId,
      isSelf: false,
      isFollowing: false,
      isFollowedBy: false,
      hasPendingRequestFromViewer: false,
      hasPendingRequestToViewer: false,
      isBlocked,
      isBlockedByMe,
      isBlockedByTarget,
      targetAccountType,
      targetAllowFollowers,
      relationStatus: "none",
    };
  }

  // Consultas ao SOCIAL
  const socialSql = relationshipSocialSql;
  const [isFollowing, isFollowedBy, hasPendingRequestFromViewer, hasPendingRequestToViewer] =
    await Promise.all([
      socialIsFollowing(socialSql, viewerId, targetId),
      socialIsFollowing(socialSql, targetId, viewerId),
      socialHasPendingRequest(socialSql, viewerId, targetId),
      socialHasPendingRequest(socialSql, targetId, viewerId),
    ]);

  let relationStatus: FollowRelationshipStatus = "none";
  if (isFollowing) {
    relationStatus = "following";
  } else if (hasPendingRequestFromViewer) {
    relationStatus = "requested";
  }

  return {
    targetUserId: targetId,
    isSelf: false,
    isFollowing,
    isFollowedBy,
    hasPendingRequestFromViewer,
    hasPendingRequestToViewer,
    isBlocked: false,
    isBlockedByMe: false,
    isBlockedByTarget: false,
    targetAccountType,
    targetAllowFollowers,
    relationStatus,
  };
}

/**
 * Seguir um usuário ou solicitar acompanhamento caso o perfil seja privado.
 * Executado com authMiddleware (identidade do context.userId).
 */
export const followUser = createServerFn({
  method: "POST",
})
  .middleware([authMiddleware])
  .validator((d: { targetUserId: string; operationId?: string }) =>
    followTargetSchema.parse(d),
  )
  .handler(async ({ context, data }) => {
    const sql = await getCore2Sql();
    return executeFollowUser(
      sql,
      context.userId,
      data.targetUserId,
      undefined,
      data.operationId,
    );
  });

/**
 * Deixar de seguir um usuário.
 */
export const unfollowUser = createServerFn({
  method: "POST",
})
  .middleware([authMiddleware])
  .validator((d: { targetUserId: string; operationId?: string }) =>
    followTargetSchema.parse(d),
  )
  .handler(async ({ context, data }) => {
    const sql = await getCore2Sql();
    return executeUnfollowUser(
      sql,
      context.userId,
      data.targetUserId,
      undefined,
      data.operationId,
    );
  });

/**
 * Cancelar solicitação de acompanhamento enviada para um perfil privado.
 */
export const cancelFollowRequest = createServerFn({
  method: "POST",
})
  .middleware([authMiddleware])
  .validator((d: { targetUserId: string; operationId?: string }) =>
    followTargetSchema.parse(d),
  )
  .handler(async ({ context, data }) => {
    const sql = await getCore2Sql();
    return executeCancelFollowRequest(
      sql,
      context.userId,
      data.targetUserId,
      undefined,
      data.operationId,
    );
  });

/**
 * Aceitar solicitação de acompanhamento recebida.
 * Apenas o proprietário (targetId = context.userId) pode aceitar.
 */
export const acceptFollowRequest = createServerFn({
  method: "POST",
})
  .middleware([authMiddleware])
  .validator((d: { requesterId: string; operationId?: string }) =>
    followRequestActionSchema.parse(d),
  )
  .handler(async ({ context, data }) => {
    const sql = await getCore2Sql();
    return executeAcceptFollowRequest(
      sql,
      context.userId,
      data.requesterId,
      undefined,
      data.operationId,
    );
  });

export const removeFollowerSchema = z.object({
  followerId: z.string().trim().min(1, "ID do seguidor é obrigatório"),
  operationId: socialOperationIdSchema.optional(),
});

export async function executeRemoveFollower(
  sql: Sql,
  ownerId: string,
  followerId: string,
  socialSqlOverride?: Sql,
  operationId?: string,
) {
  const validatedOperationId = validateSocialOperationId(
    operationId,
    "operationId",
  );
  return socialRemoveFollower({
    ownerId,
    followerId,
    operationId: validatedOperationId,
    coreSqlOverride: sql,
    socialSqlOverride,
  });
}

/**
 * Recusar solicitação de acompanhamento recebida.
 * Apenas o proprietário (targetId = context.userId) pode recusar.
 */
export const rejectFollowRequest = createServerFn({
  method: "POST",
})
  .middleware([authMiddleware])
  .validator((d: { requesterId: string; operationId?: string }) =>
    followRequestActionSchema.parse(d),
  )
  .handler(async ({ context, data }) => {
    const sql = await getCore2Sql();
    return executeRejectFollowRequest(
      sql,
      context.userId,
      data.requesterId,
      undefined,
      data.operationId,
    );
  });

/**
 * Remover um seguidor da própria lista de seguidores.
 * Somente o proprietário autenticado (followingId = context.userId) pode remover.
 */
export const removeFollower = createServerFn({
  method: "POST",
})
  .middleware([authMiddleware])
  .validator((d: { followerId: string; operationId?: string }) =>
    removeFollowerSchema.parse(d),
  )
  .handler(async ({ context, data }) => {
    const sql = await getCore2Sql();
    return executeRemoveFollower(
      sql,
      context.userId,
      data.followerId,
      undefined,
      data.operationId,
    );
  });

/**
 * Listar solicitações de acompanhamento recebidas pelo usuário logado.
 */
export const getReceivedFollowRequests = createServerFn({
  method: "GET",
})
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    const ownerId = context.userId;
    const sql = await getCore2Sql();
    const socialSql = await getSocialSql();

    const blockedIds = await getBlockedUserIds(socialSql, ownerId);
    const requests = await socialGetReceivedFollowRequests(
      socialSql,
      ownerId,
      Array.from(blockedIds),
    );

    if (requests.length === 0) return [];

    const requesterIds = requests.map((r) => r.requesterId);
    const profileMap = await hydrateProfilesFromCore(sql, requesterIds);

    const result: FollowRequestItem[] = requests.map((r) => {
      const prof = profileMap.get(r.requesterId);
      return {
        requesterId: r.requesterId,
        targetId: r.targetId,
        status: r.status,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
        nick: prof?.nick ?? "usuario",
        name: prof?.name ?? "Usuário",
        image: prof?.image ?? null,
      };
    });

    return result;
  });

/**
 * Listar solicitações de acompanhamento enviadas pelo usuário logado.
 */
export const getSentFollowRequests = createServerFn({
  method: "GET",
})
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    const viewerId = context.userId;
    const sql = await getCore2Sql();
    const socialSql = await getSocialSql();

    const blockedIds = await getBlockedUserIds(socialSql, viewerId);
    const requests = await socialGetSentFollowRequests(
      socialSql,
      viewerId,
      Array.from(blockedIds),
    );

    if (requests.length === 0) return [];

    const targetIds = requests.map((r) => r.targetId);
    const profileMap = await hydrateProfilesFromCore(sql, targetIds);

    const result: FollowRequestItem[] = requests.map((r) => {
      const prof = profileMap.get(r.targetId);
      return {
        requesterId: r.requesterId,
        targetId: r.targetId,
        status: r.status,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
        nick: prof?.nick ?? "usuario",
        name: prof?.name ?? "Usuário",
        image: prof?.image ?? null,
      };
    });

    return result;
  });

/**
 * Consultar relação detalhada entre o visitante e um perfil alvo.
 */
export const getUserRelationship = createServerFn({
  method: "GET",
})
  .middleware([optionalAuthMiddleware])
  .validator((d: { targetUserId: string }) => followTargetSchema.parse(d))
  .handler(async ({ context, data }): Promise<UserRelationship> => {
    const viewerId = context?.userId ?? null;
    const sql = await getCore2Sql();
    return executeGetUserRelationship(sql, viewerId, data.targetUserId);
  });

/* ============================================================ */
/* ETAPA 9 — BLOQUEIO E GERENCIAMENTO DE USUÁRIOS              */
/* ============================================================ */

export const blockTargetSchema = z.object({
  targetUserId: z.string().trim().min(1, "ID do usuário alvo é obrigatório"),
  operationId: socialOperationIdSchema.optional(),
});

/**
 * Executa o bloqueio entre usuários coordenando CORE (`user_block` + `user_block_generations`
 * + limpeza de notificações + outbox durável `core_social_outbox_events`) e SOCIAL
 * (`socialClearFollowRequestsOnBlock` -> `social_ledger_events` + `social_outbox_events`).
 */
/**
 * Ativa o bloqueio no SOCIAL antes de limpar follows e solicitações.
 * CORE permanece temporariamente apenas para validar a identidade do alvo e
 * entregar notificações legadas; a fonte de verdade do bloqueio é SOCIAL.
 */
export async function executeBlockUser(
  coreSql: Sql,
  blockerId: string,
  targetId: string,
  socialSqlOverride?: Sql,
  operationId?: string,
  profileSqlOverride?: Sql,
) {
  assertTransactionalSocialOverride(socialSqlOverride);
  const validatedOperationId = validateSocialOperationId(operationId, "operationId");
  const cleanBlocker = blockerId.trim();
  const cleanTarget = targetId.trim();
  if (!cleanBlocker || !cleanTarget || cleanBlocker === cleanTarget) {
    throw new Error("Você não pode bloquear este usuário.");
  }

  // Perfil do alvo é confirmado no PROFILE; não consultar CORE.user para isso.
  const targetProfile = await fetchProfileByUserId(cleanTarget, profileSqlOverride);
  if (!targetProfile) throw new Error("Usuário alvo não encontrado.");

  const socialSql = socialSqlOverride ?? (await getSocialSql());
  const preExistingFollows = await capturePreBlockFollowWatermark(
    socialSql,
    cleanBlocker,
    cleanTarget,
  );

  const fenceState = await withSocialTransaction(async (tx) => {
    await tx`
      INSERT INTO "social_block_fences" (
        "blockerId", "blockedId", "lastProcessedGeneration", "active", "updatedAt"
      )
      VALUES (${cleanBlocker}, ${cleanTarget}, 0, false, clock_timestamp())
      ON CONFLICT ("blockerId", "blockedId") DO NOTHING
    `;
    const rows = await tx<{
      lastProcessedGeneration: string | number;
      active: boolean;
      lastBlockOperationId: string | null;
    }>`
      SELECT "lastProcessedGeneration", "active", "lastBlockOperationId"
      FROM "social_block_fences"
      WHERE "blockerId" = ${cleanBlocker}
        AND "blockedId" = ${cleanTarget}
      FOR UPDATE
    `;
    const current = rows[0];
    if (!current) throw new Error("Não foi possível ler a cerca do bloqueio no SOCIAL.");
    const lastGeneration = Number(current.lastProcessedGeneration) || 0;

    if (current.active && current.lastBlockOperationId) {
      return { generation: lastGeneration, shouldClean: false };
    }

    const generation = lastGeneration + 1;
    await tx`
      UPDATE "social_block_fences"
      SET
        "active" = true,
        "lastBlockOperationId" = NULL,
        "updatedAt" = clock_timestamp()
      WHERE "blockerId" = ${cleanBlocker}
        AND "blockedId" = ${cleanTarget}
    `;
    return { generation, shouldClean: true };
  }, socialSql);

  if (fenceState.shouldClean) {
    await socialClearFollowRequestsOnBlock({
      blockerId: cleanBlocker,
      targetUserId: cleanTarget,
      operationId: validatedOperationId,
      internalOperationIdForLedger: validatedOperationId,
      blockGeneration: fenceState.generation,
      allowReconcileSameGeneration: false,
      preExistingFollows,
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
    });

    // A limpeza das notificações acontece após o bloqueio confirmado no SOCIAL.
    // Falha operacional não desfaz o bloqueio; a limpeza é best-effort.
    try {
      const notificationSql =
        process.env.NODE_ENV === "test" ? coreSql : await getOperationsSql();
      await notificationSql`
        DELETE FROM "notification"
        WHERE ("userId" = ${cleanBlocker} AND "actorId" = ${cleanTarget})
           OR ("userId" = ${cleanTarget} AND "actorId" = ${cleanBlocker})
      `;
    } catch {
      // O bloqueio já foi confirmado; não reverter por falha na limpeza.
    }
  }

  return {
    success: true,
    message: "Usuário bloqueado com sucesso.",
  };
}

/**
 * Desativa o bloqueio no SOCIAL sem reiniciar a geração monotônica.
 */
export async function executeUnblockUser(
  _coreSql: Sql,
  blockerId: string,
  targetId: string,
  socialSqlOverride?: Sql,
) {
  assertTransactionalSocialOverride(socialSqlOverride);
  const cleanBlocker = blockerId.trim();
  const cleanTarget = targetId.trim();
  if (!cleanBlocker || !cleanTarget || cleanBlocker === cleanTarget) {
    throw new Error("Operação inválida.");
  }

  const socialSql = socialSqlOverride ?? (await getSocialSql());
  await withSocialTransaction(async (tx) => {
    await tx`
      INSERT INTO "social_block_fences" (
        "blockerId", "blockedId", "lastProcessedGeneration", "active", "updatedAt"
      )
      VALUES (${cleanBlocker}, ${cleanTarget}, 0, false, clock_timestamp())
      ON CONFLICT ("blockerId", "blockedId") DO NOTHING
    `;
    await tx`
      UPDATE "social_block_fences"
      SET
        "active" = false,
        "lastBlockOperationId" = NULL,
        "updatedAt" = clock_timestamp()
      WHERE "blockerId" = ${cleanBlocker}
        AND "blockedId" = ${cleanTarget}
        AND "active" = true
    `;
  }, socialSql);
  return {
    success: true,
    message: "Usuário desbloqueado com sucesso.",
  };
}

export interface BlockedUserRow {
  userId: string;
  nick: string | null;
  name: string | null;
  image: string | null;
  blockedAt: string;
}

export async function executeGetMyBlockedUsers(
  socialSql: Sql,
  userId: string,
  profileSqlOverride?: Sql,
): Promise<BlockedUserItem[]> {
  const rows = await socialSql<{
    userId: string;
    blockedAt: string;
  }>`
    select
      "blockedId" as "userId",
      to_char("updatedAt" at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "blockedAt"
    from "social_block_fences"
    where "blockerId" = ${userId}
      and "active" = true
    order by "updatedAt" desc
  `;

  const profileMap = await fetchProfileMapByUserIds(
    rows.map((r) => r.userId),
    profileSqlOverride,
  );

  return rows.map((r) => {
    const prof = profileMap.get(r.userId);
    const nick = prof?.nick ?? r.userId;
    const name = prof?.displayName ?? prof?.nick ?? "Usuário";
    const image = prof?.avatarUrl ?? null;
    return {
      id: r.userId,
      userId: r.userId,
      nick,
      username: nick,
      name,
      image,
      blockedAt: r.blockedAt,
    };
  });
}

export async function executeGetUserBlockStatus(
  socialSql: Sql,
  viewerId: string,
  targetId: string,
): Promise<UserBlockStatus> {
  const rows = await socialSql<{
    isBlockedByMe: boolean;
    isBlockedByTarget: boolean;
  }>`
    select
      exists(
        select 1 from "social_block_fences"
        where "blockerId" = ${viewerId} and "blockedId" = ${targetId}
          and "active" = true
      ) as "isBlockedByMe",
      exists(
        select 1 from "social_block_fences"
        where "blockerId" = ${targetId} and "blockedId" = ${viewerId}
          and "active" = true
      ) as "isBlockedByTarget"
  `;

  const isBlockedByMe = Boolean(rows[0]?.isBlockedByMe);
  const isBlockedByTarget = Boolean(rows[0]?.isBlockedByTarget);

  return {
    targetUserId: targetId,
    isBlockedByMe,
    isBlockedByTarget,
    hasBlock: isBlockedByMe || isBlockedByTarget,
    isBlocked: isBlockedByMe || isBlockedByTarget,
  };
}

/**
 * Bloquear outro usuário.
 * Protegido por authMiddleware (identidade garantida por context.userId).
 */
export const blockUser = createServerFn({
  method: "POST",
})
  .middleware([authMiddleware])
  .validator((d: { targetUserId: string; operationId?: string }) =>
    blockTargetSchema.parse(d),
  )
  .handler(async ({ context, data }) => {
    const [coreSql, socialSql, profileSql] = await Promise.all([
      getCore2Sql(),
      getSocialSql(),
      getProfileSql(),
    ]);
    return executeBlockUser(
      coreSql,
      context.userId,
      data.targetUserId,
      socialSql,
      data.operationId,
      profileSql,
    );
  });

/**
 * Desbloquear usuário.
 * Protegido por authMiddleware (apenas o proprietário pode remover).
 */
export const unblockUser = createServerFn({
  method: "POST",
})
  .middleware([authMiddleware])
  .validator((d: { targetUserId: string }) => blockTargetSchema.parse(d))
  .handler(async ({ context, data }) => {
    const socialSql = await getSocialSql();
    return executeUnblockUser(socialSql, context.userId, data.targetUserId, socialSql);
  });

/**
 * Listar usuários bloqueados pelo usuário autenticado.
 * Protegido por authMiddleware.
 */
export const getMyBlockedUsers = createServerFn({
  method: "GET",
})
  .middleware([authMiddleware])
  .handler(async ({ context }): Promise<BlockedUserItem[]> => {
    const [socialSql, profileSql] = await Promise.all([getSocialSql(), getProfileSql()]);
    return executeGetMyBlockedUsers(socialSql, context.userId, profileSql);
  });

/**
 * Consultar o estado de bloqueio entre o usuário autenticado e um perfil.
 * Protegido por authMiddleware.
 */
export const getUserBlockStatus = createServerFn({
  method: "GET",
})
  .middleware([authMiddleware])
  .validator((d: { targetUserId: string }) => blockTargetSchema.parse(d))
  .handler(async ({ context, data }): Promise<UserBlockStatus> => {
    const socialSql = await getSocialSql();
    return executeGetUserBlockStatus(socialSql, context.userId, data.targetUserId);
  });

/* ============================================================ */
/* PESQUISA DE USUÁRIOS (ETAPA 12)                              */
/* ============================================================ */

export interface SearchUserItem {
  userId: string;
  nick: string;
  displayName: string;
  avatarUrl: string | null;
  accountType: AccountType;
  isFollowing: boolean;
  isOwner: boolean;
  isVerified?: boolean;
  verifiedBlue?: boolean;
}

export const searchUsersSchema = z.object({
  query: z.string(),
  page: z.number().int().min(1).optional().default(1),
  limit: z.number().int().min(1).max(20).optional().default(20),
});

export type SearchUsersInput = z.infer<typeof searchUsersSchema>;

export async function executeSearchUsers(
  sql: Sql,
  viewerUserId: string | null,
  params: { query: string; page?: number; limit?: number },
  socialSqlOverride?: Sql,
  profileSqlOverride?: Sql,
): Promise<SearchUserItem[]> {
  let cleanQuery = (params.query || "").trim();
  if (cleanQuery.startsWith("@")) {
    cleanQuery = cleanQuery.slice(1).trim();
  }

  // Termo mínimo de 2 caracteres após normalização
  if (cleanQuery.length < 2) {
    return [];
  }

  const limit = Math.min(Math.max(1, params.limit ?? 20), 20);
  const page = Math.max(1, params.page ?? 1);
  const offset = (page - 1) * limit;

  // Escapar %, _ e \ para pesquisa literal com ILIKE
  const escapedQuery = cleanQuery.replace(/[\\%_]/g, "\\$&");
  const searchPattern = `%${escapedQuery}%`;
  const cleanQueryLower = cleanQuery.toLowerCase();
  const candidatePoolLimit = Math.max(200, (offset + limit) * 5);

  const profileSql = await resolveProfileSql(profileSqlOverride);
  const socialSql = socialSqlOverride ?? (await getSocialSql());

  // 1. Buscar candidatos por nick / displayName no banco PROFILE
  const profileMatches = await profileSql<{ userId: string }>`
    select "userId"
    from "profile"
    where "nick" ilike ${searchPattern} escape '\\'
       or "displayName" ilike ${searchPattern} escape '\\'
    order by
      case when lower(trim("nick")) = ${cleanQueryLower} then 0 else 1 end asc,
      lower(coalesce("nick", "userId")) asc
    limit ${candidatePoolLimit}
  `;
  const profileMatchedIds = profileMatches.map((r) => r.userId).filter(Boolean);

  // 2. Buscar usuários no CORE (por name/id OU presentes no resultado de PROFILE), excluindo bloqueios
  const coreCandidates = viewerUserId
    ? await sql<{
        userId: string;
        userName: string | null;
        userImage: string | null;
      }>`
        select
          u."id" as "userId",
          u."name" as "userName",
          u."image" as "userImage"
        from "user" u
        where (
            u."name" ilike ${searchPattern} escape '\\'
            or u."id" ilike ${searchPattern} escape '\\'
            or lower(u."id") = ${cleanQueryLower}
            or (${profileMatchedIds.length > 0} and u."id" = any(${profileMatchedIds}::text[]))
          )
      `
    : await sql<{
        userId: string;
        userName: string | null;
        userImage: string | null;
      }>`
        select
          u."id" as "userId",
          u."name" as "userName",
          u."image" as "userImage"
        from "user" u
        where (
            u."name" ilike ${searchPattern} escape '\\'
            or u."id" ilike ${searchPattern} escape '\\'
            or lower(u."id") = ${cleanQueryLower}
            or (${profileMatchedIds.length > 0} and u."id" = any(${profileMatchedIds}::text[]))
          )
      `;

  const blockedIds = viewerUserId
    ? await getBlockedUserIds(socialSql, viewerUserId)
    : new Set<string>();
  const visibleCandidates = coreCandidates.filter((candidate) => !blockedIds.has(candidate.userId));
  if (visibleCandidates.length === 0) {
    return [];
  }

  // 3. Hidratar os dados do PROFILE dos candidatos não bloqueados.
  const profileMap = await fetchProfileMapByUserIds(
    visibleCandidates.map((c) => c.userId),
    profileSql,
  );

  // 4. Ordenar e paginar.
  const merged = visibleCandidates.map((u) => {
    const prof = profileMap.get(u.userId);
    const nick = prof?.nick || u.userId;
    const displayName = prof?.displayName || u.userName || prof?.nick || "Usuário";
    const avatarUrl = prof?.avatarUrl || u.userImage || null;
    const accountType: AccountType = prof?.accountType === "private" ? "private" : "public";
    const exactMatchRank =
      (prof?.nick && prof.nick.trim().toLowerCase() === cleanQueryLower) ||
      u.userId.trim().toLowerCase() === cleanQueryLower
        ? 0
        : 1;
    const sortKey = (prof?.nick || u.userName || u.userId).toLowerCase();

    return {
      userId: u.userId,
      nick,
      displayName,
      avatarUrl,
      accountType,
      isOwner: Boolean(viewerUserId && u.userId === viewerUserId),
      isVerified: Boolean(prof?.isVerified),
      verifiedBlue: Boolean(prof?.verifiedBlue),
      exactMatchRank,
      sortKey,
    };
  });

  merged.sort((a, b) => {
    if (a.exactMatchRank !== b.exactMatchRank) {
      return a.exactMatchRank - b.exactMatchRank;
    }
    if (a.sortKey !== b.sortKey) {
      return a.sortKey < b.sortKey ? -1 : 1;
    }
    return a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0;
  });

  const paged = merged.slice(offset, offset + limit);

  let followingSet = new Set<string>();
  if (viewerUserId && paged.length > 0) {
    const candidateIds = paged.map((r) => r.userId);
    followingSet = await socialFilterFollowingSet(socialSql, viewerUserId, candidateIds);
  }

  return paged.map((r) => ({
    userId: r.userId,
    nick: r.nick,
    displayName: r.displayName,
    avatarUrl: r.avatarUrl,
    accountType: r.accountType,
    isFollowing: followingSet.has(r.userId),
    isOwner: r.isOwner,
    isVerified: r.isVerified,
    verifiedBlue: r.verifiedBlue,
  }));
}

/**
 * Pesquisar usuários da comunidade Hikari por nick, displayName ou nome da conta.
 * Suporta paginação, bloqueio bilateral para visitantes autenticados e ordenação estável.
 */
export const searchUsers = createServerFn({
  method: "GET",
})
  .middleware([optionalAuthMiddleware])
  .validator((d: { query: string; page?: number; limit?: number }) =>
    searchUsersSchema.parse(d),
  )
  .handler(async ({ context, data }): Promise<SearchUserItem[]> => {
    const cleanQuery = (data.query || "").replace(/^@+/, "").trim();
    if (cleanQuery.length < 2) {
      return [];
    }

    const { getRequest } = await import("@tanstack/react-start/server");
    let request: Request | null;
    try {
      request = getRequest() ?? null;
    } catch {
      request = null;
    }

    if (request) {
      const { evaluateAdaptiveGate } = await import(
        "@/lib/security/adaptive-gate.server"
      );
      const gate = await evaluateAdaptiveGate({
        request,
        scope: "search_users",
      });
      if (gate.status !== "allow") {
        throw new Error(
          `${gate.code ?? "CHALLENGE_REQUIRED"}: ${
            gate.message ??
            "Verificação de segurança necessária para continuar."
          }`,
        );
      }
    }

    const sql = await getCore2Sql();
    const viewerUserId = context?.userId ?? null;
    return executeSearchUsers(sql, viewerUserId, data);
  });

/* ============================================================ */
/* GESTÃO ADMINISTRATIVA DE SELOS DE IDENTIDADE DO HIKARI       */
/* ============================================================ */

export const setUserBadgeSchema = z.object({
  targetUserId: z.string().trim().min(1, "ID do usuário é obrigatório"),
  badge: z.enum(["H", "ADMIN", "NEXUS"]),
  enabled: z.boolean(),
});

export interface SetUserBadgeResult {
  success: true;
  targetUserId: string;
  badge: ProfileBadgeType;
  enabled: boolean;
  badgeH: boolean;
  badgeAdmin: boolean;
  badgeNexus: boolean;
}

export async function executeSetUserBadge(
  sql: Sql,
  actor: { userId: string; email?: string | null },
  rawInput: {
    targetUserId: string;
    badge: ProfileBadgeType;
    enabled: boolean;
  },
  profileSqlOverride?: Sql,
): Promise<SetUserBadgeResult> {
  const parsed = setUserBadgeSchema.parse(rawInput);

  // Validação canônica no servidor: somente administradores autorizados podem conceder/remover selos.
  // O selo ADMIN ("badgeAdmin") é exclusivamente visual e nunca concede privilégios administrativos.
  const { isAuthorizedAdminAccount } = await import("@/lib/auth/admin-guard");
  const profileSql = await resolveProfileSql(profileSqlOverride);
  const [actorRows, actorProfileRows] = await Promise.all([
    sql<{ email: string | null }>`
      select "email" from "user" where "id" = ${actor.userId} limit 1
    `,
    sql<{ role: string | null }>`
      select "role" from "profile" where "userId" = ${actor.userId} limit 1
    `,
  ]);
  const actorRow = {
    email: actorRows[0]?.email ?? null,
    role: actorProfileRows[0]?.role ?? null,
  };
  const authorized = await isAuthorizedAdminAccount({
    userId: actor.userId,
    email: actorRow?.email ?? actor.email ?? null,
    profileRole: actorRow?.role ?? null,
  });
  if (!authorized) {
    throw new Error(
      "Acesso negado. Apenas administradores autorizados podem conceder ou remover selos.",
    );
  }

  const targetUsers = await sql<{
    id: string;
    name: string | null;
    image: string | null;
  }>`
    select "id", "name", "image"
    from "user"
    where "id" = ${parsed.targetUserId}
    limit 1
  `;
  const targetUser = targetUsers[0];
  if (!targetUser) {
    throw new Error("Usuário alvo não encontrado.");
  }

  await ensureUserProfile(profileSql, targetUser);

  let updatedRows: Array<{
    badgeH: boolean;
    badgeAdmin: boolean;
    badgeNexus: boolean;
  }>;

  try {
    if (parsed.badge === "H") {
      updatedRows = await profileSql<{
        badgeH: boolean;
        badgeAdmin: boolean;
        badgeNexus: boolean;
      }>`
        update "profile"
        set
          "badgeH" = ${parsed.enabled},
          "updatedAt" = current_timestamp
        where "userId" = ${parsed.targetUserId}
        returning
          coalesce("badgeH", false) as "badgeH",
          coalesce("badgeAdmin", false) as "badgeAdmin",
          coalesce("badgeNexus", false) as "badgeNexus"
      `;
    } else if (parsed.badge === "ADMIN") {
      updatedRows = await profileSql<{
        badgeH: boolean;
        badgeAdmin: boolean;
        badgeNexus: boolean;
      }>`
        update "profile"
        set
          "badgeAdmin" = ${parsed.enabled},
          "updatedAt" = current_timestamp
        where "userId" = ${parsed.targetUserId}
        returning
          coalesce("badgeH", false) as "badgeH",
          coalesce("badgeAdmin", false) as "badgeAdmin",
          coalesce("badgeNexus", false) as "badgeNexus"
      `;
    } else {
      updatedRows = await profileSql<{
        badgeH: boolean;
        badgeAdmin: boolean;
        badgeNexus: boolean;
      }>`
        update "profile"
        set
          "badgeNexus" = ${parsed.enabled},
          "updatedAt" = current_timestamp
        where "userId" = ${parsed.targetUserId}
        returning
          coalesce("badgeH", false) as "badgeH",
          coalesce("badgeAdmin", false) as "badgeAdmin",
          coalesce("badgeNexus", false) as "badgeNexus"
      `;
    }
  } catch (err) {
    if (isMissingBadgeColumnError(err)) {
      throw new Error(
        "As colunas de selos (migração 0053_profile_badges.sql) ainda não foram aplicadas ao banco de dados.",
        { cause: err },
      );
    }
    throw err;
  }

  const updated = updatedRows[0];
  if (!updated) {
    throw new Error("Não foi possível atualizar o selo do perfil.");
  }

  return {
    success: true,
    targetUserId: parsed.targetUserId,
    badge: parsed.badge,
    enabled: parsed.enabled,
    badgeH: Boolean(updated.badgeH),
    badgeAdmin: Boolean(updated.badgeAdmin),
    badgeNexus: Boolean(updated.badgeNexus),
  };
}

export const setUserBadge = createServerFn({
  method: "POST",
})
  .middleware([adminMiddleware])
  .validator((d: { targetUserId: string; badge: ProfileBadgeType; enabled: boolean }) =>
    setUserBadgeSchema.parse(d),
  )
  .handler(async ({ context, data }) => {
    const sql = await getCore2Sql();
    return executeSetUserBadge(
      sql,
      {
        userId: context.adminSession.id,
        email: context.adminSession.email,
      },
      data,
    );
  });

export async function executeGetReceivedFollowRequestsCount(
  _sql: Sql,
  ownerId: string,
  socialSqlOverride?: Sql,
): Promise<{ count: number }> {
  const socialClient = socialSqlOverride ?? (await getSocialSql());
  const blockedIds = await getBlockedUserIds(socialClient, ownerId);
  const rows =
    blockedIds.size > 0
      ? await socialClient<{ count: string }>`
          select count(*)::text as count
          from "user_follow_request" r
          where r."targetId" = ${ownerId}
            and r."status" = 'pending'
            and not (r."requesterId" = any(${Array.from(blockedIds)}::text[]))
        `
      : await socialClient<{ count: string }>`
          select count(*)::text as count
          from "user_follow_request" r
          where r."targetId" = ${ownerId}
            and r."status" = 'pending'
        `;

  return { count: Number(rows[0]?.count ?? "0") };
}

/**
 * Retornar apenas a quantidade de solicitações de acompanhamento recebidas (otimização de leitura inicial).
 */
export const getReceivedFollowRequestsCount = createServerFn({
  method: "GET",
})
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    const socialSql = await getSocialSql();
    return executeGetReceivedFollowRequestsCount(socialSql, context.userId, socialSql);
  });





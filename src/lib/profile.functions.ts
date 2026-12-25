import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

import {
  adminMiddleware,
  authMiddleware,
  optionalAuthMiddleware,
} from "@/lib/auth/middleware";
import { getSql, type Sql } from "@/lib/db";
import { getCore2Sql, isCore2Configured } from "@/lib/core2-db";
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
  readSocialDatabaseUrl,
} from "@/lib/social-db";
import { getCommentsSql } from "@/lib/comments-db";
import {
  fetchProfileByUserId,
  fetchProfileMapByUserIds,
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
  syncSocialBlockFenceOnUnblock,
} from "@/lib/social-mutations";
import {
  dispatchCoreBlockOutboxEventById,
  parsePreExistingFollowsFromPayload,
  recordCoreBlockWithOutboxInCoreTx,
  recordCoreUnblockInCoreTx,
} from "@/lib/core-block-outbox";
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

async function resolveProfileAuthUserSql(options?: {
  authSqlOverride?: Sql | null;
}): Promise<Sql | null> {
  if (options?.authSqlOverride !== undefined) {
    return options.authSqlOverride;
  }
  if (isCore2Configured()) {
    return getCore2Sql();
  }
  return null;
}

function createLazyCoreSqlResolver(
  explicitCoreSql: Sql | null | undefined,
): () => Promise<Sql> {
  let pending: Promise<Sql> | null = null;
  return () => {
    if (explicitCoreSql) {
      return Promise.resolve(explicitCoreSql);
    }
    if (!pending) {
      pending = getSql();
    }
    return pending;
  };
}

/**
 * Avaliador central de privacidade e visibilidade de seções do perfil (Migration 0020).
 * Executado estritamente no servidor.
 */
export async function evaluateUserPrivacy(
  sql: Sql | null,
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
    const coreSql = sql ?? (await getSql());
    const blockRows = await coreSql<{
      isBlockedByOwner: boolean;
      isBlockedByViewer: boolean;
    }>`
      select
        exists (
          select 1 from "user_block"
          where "blockerId" = ${ownerUserId} and "blockedId" = ${viewerUserId}
        ) as "isBlockedByOwner",
        exists (
          select 1 from "user_block"
          where "blockerId" = ${viewerUserId} and "blockedId" = ${ownerUserId}
        ) as "isBlockedByViewer"
    `;

    const r = blockRows[0];
    isBlockedByTarget = Boolean(r?.isBlockedByOwner);
    isBlockedByMe = Boolean(r?.isBlockedByViewer);
    isBlocked = Boolean(isBlockedByTarget || isBlockedByMe);

    if (!isBlocked) {
      try {
        const socialSql = socialSqlOverride ?? (await getSocialSql());
        isFollower = await socialIsFollowing(socialSql, viewerUserId, ownerUserId);
      } catch {
        isFollower = false;
      }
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

export async function queryMainUserProfileRow(
  _sql: Sql | null,
  userId: string,
  profileSqlOverride?: Sql,
  authSqlOverride?: Sql | null,
): Promise<ExecuteGetProfileMainRow | undefined> {
  const authSql = await resolveProfileAuthUserSql({ authSqlOverride });
  const [userRows, profile] = await Promise.all([
    authSql
      ? authSql<{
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
        `
      : Promise.resolve([]),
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

export async function executeGetProfile(
  sql: Sql | null,
  userId: string,
  socialSqlOverride?: Sql,
  commentsSqlOverride?: Sql,
  profileSqlOverride?: Sql,
  authSqlOverride?: Sql | null,
): Promise<UserProfile> {
  const profileSql = await resolveProfileSql(profileSqlOverride);
  const [initialRow, commentCount] = await Promise.all([
    queryMainUserProfileRow(sql, userId, profileSql, authSqlOverride),
    getSafeUserCommentCount(userId, commentsSqlOverride),
  ]);

  let followersCount: number;
  let followingCount: number;
  try {
    const resolveCoreSql = createLazyCoreSqlResolver(sql);
    const [socialSql, coreSql] = await Promise.all([
      socialSqlOverride ? Promise.resolve(socialSqlOverride) : getSocialSql(),
      resolveCoreSql(),
    ]);
    const blockedSet = await getBlockedUserIds(coreSql, userId);
    const blockedList = Array.from(blockedSet);
    const [fCount, ingCount] = await Promise.all([
      socialCountFollowers(socialSql, userId, blockedList),
      socialCountFollowing(socialSql, userId, blockedList),
    ]);
    followersCount = fCount;
    followingCount = ingCount;
  } catch {
    followersCount = 0;
    followingCount = 0;
  }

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
      return executeGetProfile(null, context.userId);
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

export async function queryPublicProfileByNick(
  _sql: Sql | null,
  nick: string,
  profileSqlOverride?: Sql,
  authSqlOverride?: Sql | null,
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

  const authSql = await resolveProfileAuthUserSql({ authSqlOverride });
  let user: {
    id: string;
    name: string | null;
    image: string | null;
    createdAt: string | Date | null;
  } | undefined;

  if (authSql) {
    const userRows = await authSql<{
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
    user = userRows[0];
  }

  return buildPublicProfileLookupRow(
    user ?? {
      id: profileRow.userId,
      name: profileRow.displayName,
      image: profileRow.avatarUrl,
      createdAt: profileRow.createdAt,
    },
    {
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
    },
  );
}

async function queryPublicProfileByUserId(
  _sql: Sql | null,
  targetUserId: string,
  profileSqlOverride?: Sql,
  authSqlOverride?: Sql | null,
): Promise<PublicProfileLookupRow | undefined> {
  const authSql = await resolveProfileAuthUserSql({ authSqlOverride });
  const [userRows, profile] = await Promise.all([
    authSql
      ? authSql<{
          id: string;
          name: string | null;
          image: string | null;
          createdAt: string | Date | null;
        }>`
          select "id", "name", "image", "createdAt"
          from "user"
          where "id" = ${targetUserId}
          limit 1
        `
      : Promise.resolve([]),
    fetchProfileByUserId(targetUserId, profileSqlOverride),
  ]);

  const user = userRows[0];
  if (!user && !profile) {
    return undefined;
  }

  return buildPublicProfileLookupRow(
    user ?? {
      id: profile!.userId,
      name: profile!.displayName,
      image: profile!.avatarUrl,
      createdAt: profile!.createdAt ?? null,
    },
    profile ?? undefined,
  );
}

async function resolvePublicProfileRow(
  sql: Sql | null,
  rawNick: unknown,
  profileSqlOverride?: Sql,
  authSqlOverride?: Sql | null,
): Promise<PublicProfileLookupRow> {
  const nick = normalizeNick(rawNick);
  if (!nick) {
    throw new Error("Nick não informado.");
  }

  const profileSql = await resolveProfileSql(profileSqlOverride);
  const rawInput =
    typeof rawNick === "string" ? rawNick.trim().replace(/^@+/, "") : "";

  // 1. Busca prioritária por nick utilizando o índice "profile_nick_unique_idx" no banco PROFILE
  let row = await queryPublicProfileByNick(sql, nick, profileSql, authSqlOverride);

  // 2. Se não encontrado por nick, buscar por userId no PROFILE (+ auth CORE2 se disponível)
  if (!row && rawInput) {
    row = await queryPublicProfileByUserId(sql, rawInput, profileSql, authSqlOverride);
  }

  // 3. Fallback adicional para IDs normalizados caso rawInput divirja
  if (!row && nick && nick !== rawInput) {
    row = await queryPublicProfileByUserId(sql, nick, profileSql, authSqlOverride);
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

async function resolveViewerAdminMeta(options: {
  viewerUserId: string | null;
  checkViewerAdmin: boolean;
  explicitCoreSql: Sql | null;
  authSqlOverride?: Sql | null;
}): Promise<{ viewerEmail: string | null; viewerRole: string | null }> {
  const { viewerUserId, checkViewerAdmin, explicitCoreSql, authSqlOverride } = options;
  if (!checkViewerAdmin || !viewerUserId) {
    return { viewerEmail: null, viewerRole: null };
  }

  const authSql = await resolveProfileAuthUserSql({ authSqlOverride });
  const [viewerEmail, viewerRole] = await Promise.all([
    (async () => {
      if (authSql) {
        try {
          const rows = await authSql<{ email: string | null }>`
            select u."email"
            from "user" u
            where u."id" = ${viewerUserId}
            limit 1
          `;
          return rows[0]?.email ?? null;
        } catch {
          return null;
        }
      }
      if (explicitCoreSql) {
        try {
          const rows = await explicitCoreSql<{ email: string | null }>`
            select u."email"
            from "user" u
            where u."id" = ${viewerUserId}
            limit 1
          `;
          return rows[0]?.email ?? null;
        } catch {
          return null;
        }
      }
      return null;
    })(),
    (async () => {
      if (!explicitCoreSql) {
        return null;
      }
      try {
        const rows = await explicitCoreSql<{ role: string | null }>`
          select p."role"
          from "profile" p
          where p."userId" = ${viewerUserId}
          limit 1
        `;
        return rows[0]?.role ?? null;
      } catch {
        return null;
      }
    })(),
  ]);

  return { viewerEmail, viewerRole };
}

export async function executeGetPublicProfile(
  sql: Sql | null,
  rawNick: unknown,
  viewerUserId: string | null,
  socialSqlOverride?: Sql,
  profileSqlOverride?: Sql,
  commentsSqlOverride?: Sql,
  authSqlOverride?: Sql | null,
): Promise<PublicUserProfile> {
  const row = await resolvePublicProfileRow(
    sql,
    rawNick,
    profileSqlOverride,
    authSqlOverride,
  );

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
  const resolveCoreSql = createLazyCoreSqlResolver(sql);

  const [viewerAdminMeta, commentCount] = await Promise.all([
    resolveViewerAdminMeta({
      viewerUserId,
      checkViewerAdmin,
      explicitCoreSql: sql,
      authSqlOverride,
    }),
    privacy.canViewComments
      ? getSafeUserCommentCount(row.userId, commentsSqlOverride)
      : Promise.resolve(0),
  ]);

  let followersCount = 0;
  let followingCount = 0;
  let hasPendingRequest = false;
  let isFollowedBy = false;

  try {
    const socialSql = socialSqlOverride ?? (await getSocialSql());
    const blockedList =
      privacy.canViewFollowers
        ? Array.from(
            await getMutualBlockedUserIds(
              await resolveCoreSql(),
              row.userId,
              viewerUserId,
            ),
          )
        : [];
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
    // Fail-closed default
  }

  let canManageBadges = false;
  if (checkViewerAdmin && viewerUserId) {
    const { isAuthorizedAdminAccount } = await import("@/lib/auth/admin-guard");
    canManageBadges = await isAuthorizedAdminAccount({
      userId: viewerUserId,
      email: viewerAdminMeta.viewerEmail ?? null,
      ...(viewerAdminMeta.viewerRole !== null
        ? { profileRole: viewerAdminMeta.viewerRole }
        : {}),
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
      return executeGetPublicProfile(null, data?.nick, viewerUserId);
    });

/**
 * Loader agregado para perfis públicos:
 * 1) Resolve perfil alvo e avalia privacidade no servidor usando apenas context.userId.
 * 2) Reutiliza a avaliação de privacidade em toda a requisição sem queries repetidas.
 * 3) Se for o próprio dono, retorna payload leve imediato para redirecionamento para /account.
 * 4) Busca em paralelo contagens sociais, acompanhamento mínimo e favoritos agrupados somente quando permitido.
 */
export async function executeGetPublicProfileBundle(
  sql: Sql | null,
  rawNick: unknown,
  viewerUserId: string | null,
  socialSqlOverride?: Sql,
  profileSqlOverride?: Sql,
  commentsSqlOverride?: Sql,
  authSqlOverride?: Sql | null,
): Promise<PublicProfileBundle> {
  const row = await resolvePublicProfileRow(
    sql,
    rawNick,
    profileSqlOverride,
    authSqlOverride,
  );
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
  const resolveCoreSql = createLazyCoreSqlResolver(sql);

  let trackingStatsFailed = false;
  let favoritesFailed = false;

  const [viewerAdminMeta, bundleCommentCount, trackingStats, favoritesRes] = await Promise.all([
    resolveViewerAdminMeta({
      viewerUserId,
      checkViewerAdmin,
      explicitCoreSql: sql,
      authSqlOverride,
    }),
    privacy.canViewComments
      ? getSafeUserCommentCount(row.userId, commentsSqlOverride)
      : Promise.resolve(0),
    canFetchTracking
      ? resolveCoreSql()
          .then((coreSql) =>
            executeGetPublicTrackingStatsSummary(coreSql, row.userId, viewerUserId, {
              privacy,
            }),
          )
          .catch((err) => {
            trackingStatsFailed = true;
            console.warn(
              "[profile] Falha parcial ao carregar Anime Stats no perfil público:",
              err instanceof Error ? err.message : err,
            );
            return createEmptyTrackingStatsSummary();
          })
      : Promise.resolve(createEmptyTrackingStatsSummary()),
    canFetchFavorites
      ? resolveCoreSql()
          .then((coreSql) =>
            executeGetPublicProfileFavorites(coreSql, row.userId, viewerUserId, {
              privacy,
            }),
          )
          .catch((err) => {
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
    const socialSql = socialSqlOverride ?? (await getSocialSql());
    const blockedList =
      privacy.canViewFollowers
        ? Array.from(
            await getMutualBlockedUserIds(
              await resolveCoreSql(),
              row.userId,
              viewerUserId,
            ),
          )
        : [];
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
    // Fail-closed default
  }

  let canManageBadges = false;
  if (checkViewerAdmin && viewerUserId) {
    const { isAuthorizedAdminAccount } = await import("@/lib/auth/admin-guard");
    canManageBadges = await isAuthorizedAdminAccount({
      userId: viewerUserId,
      email: viewerAdminMeta.viewerEmail ?? null,
      ...(viewerAdminMeta.viewerRole !== null
        ? { profileRole: viewerAdminMeta.viewerRole }
        : {}),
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
    return executeGetPublicProfileBundle(null, data.nick, viewerUserId);
  });

/**
 * Loader agregado para o próprio perfil (/account):
 * Valida sessão exclusivamente no servidor (cookie ou Bearer token) e reúne
 * perfil, contagem de solicitações, resumo agregado de tracking e favoritos em paralelo
 * com isolamento de falhas parciais nas seções auxiliares.
 */
export async function executeGetAccountProfileBundle(
  sql: Sql | null,
  userId: string,
  socialSqlOverride?: Sql,
  commentsSqlOverride?: Sql,
  profileSqlOverride?: Sql,
  authSqlOverride?: Sql | null,
): Promise<AccountProfileBundle> {
  const cleanUserId = (userId || "").trim();
  if (!cleanUserId) {
    throw new Error("Usuário não autenticado.");
  }

  const resolveCoreSql = createLazyCoreSqlResolver(sql);

  const [profileSettled, requestsSettled, trackingSettled, favoritesSettled] =
    await Promise.allSettled([
      executeGetProfile(
        sql,
        cleanUserId,
        socialSqlOverride,
        commentsSqlOverride,
        profileSqlOverride,
        authSqlOverride,
      ),
      resolveCoreSql().then((coreSql) =>
        executeGetReceivedFollowRequestsCount(coreSql, cleanUserId, socialSqlOverride),
      ),
      resolveCoreSql().then((coreSql) =>
        executeGetMyTrackingStatsSummary(coreSql, cleanUserId),
      ),
      resolveCoreSql().then((coreSql) =>
        executeGetMyProfileFavorites(coreSql, cleanUserId, {}),
      ),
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
    return executeGetAccountProfileBundle(null, context.userId);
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

  // 1. CORE: Buscar usuários bloqueados
  const blockedSet = await getBlockedUserIds(sql, currentUserId);
  const blockedList = Array.from(blockedSet);

  // 2. SOCIAL: Contagem e IDs paginados dos seguidores
  const socialSql = socialSqlOverride ?? (await getSocialSql());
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
      const sql = await getSql();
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

  // 1. CORE: Buscar usuários bloqueados
  const blockedSet = await getBlockedUserIds(sql, currentUserId);
  const blockedList = Array.from(blockedSet);

  // 2. SOCIAL: Contagem e IDs paginados de quem o usuário segue
  const socialSql = socialSqlOverride ?? (await getSocialSql());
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
      const sql = await getSql();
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
): Promise<ProfileCommentsResponse> {
  const safePage = Math.max(1, page);
  const safeLimit = Math.max(1, Math.min(50, limit));
  const offset = (safePage - 1) * safeLimit;
  const commentsSql = commentsSqlOverride ?? (await getCommentsSql());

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
            ? sql.query<{ id: string; title: string; cover: string | null }>(
                `SELECT "id", "title", "cover"
                 FROM "catalog_anime"
                 WHERE "id" = ANY($1::text[])
                   AND "archived_at" IS NULL;`,
                [distinctAnimeIds],
              )
            : Promise.resolve([] as Array<{ id: string; title: string; cover: string | null }>),
          distinctAnimeIds.length > 0
            ? sql.query<{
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
      ? await resolveCatalogMetadataMap(sql, missingCommentAnimeIds)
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
    const sql = await getSql();
    return executeGetComments(
      sql,
      context.userId,
      context.userId,
      true,
      data?.page ?? 1,
      data?.limit ?? 15,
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

    const sql = await getSql();
    const privacy = await evaluateUserPrivacy(sql, userId, viewerUserId);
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
  },
): Promise<UserActivitiesResponse> {
  const isOwner =
    typeof permissionsOrIsOwner === "boolean"
      ? permissionsOrIsOwner
      : Boolean(permissionsOrIsOwner.isOwner);
  const canViewLists =
    typeof permissionsOrIsOwner === "boolean"
      ? permissionsOrIsOwner
      : Boolean(permissionsOrIsOwner.canViewLists ?? isOwner);
  const canViewFavorites =
    typeof permissionsOrIsOwner === "boolean"
      ? permissionsOrIsOwner
      : Boolean(permissionsOrIsOwner.canViewFavorites ?? isOwner);

  const safePage = Math.max(1, page);
  const safeLimit = Math.max(1, Math.min(50, limit));
  const offset = (safePage - 1) * safeLimit;
  const isPreview = Boolean(options?.preview);
  const branchLimit = options?.cursor ? safeLimit : offset + safeLimit;

  // Suporte a cursor ("createdAt_id") para paginação cronológica eficiente
  let cursorCreatedAt: string | null = null;
  let cursorId: string | null = null;
  if (options?.cursor) {
    const parts = options.cursor.split("_");
    if (parts.length >= 2) {
      cursorCreatedAt = parts[0];
      cursorId = parts.slice(1).join("_");
    }
  }

  // Consulta de seleção com pushdown de LIMIT em cada branch do UNION ALL,
  // aproveitando índices compostos e varreduras parciais limitadas
  const selectQuery = `
    WITH user_activities AS (
      -- 1. Episódios assistidos exclusivos (playback ou históricos)
      (
        SELECT
          'watched:' || uwe."animeId" || ':' || uwe."episodeId" || ':' || to_char(uwe."watchedAt" at time zone 'UTC', 'YYYYMMDDHH24MISSMS') AS "id",
          'watched_episode' AS "type",
          uwe."watchedAt" AS "createdAt",
          'Atualizou o progresso de ' || COALESCE(ca."title", (uat."animeSnapshot"->>'title'), 'este anime') || ' para o episódio ' || uwe."episodeNumber" || '.' AS "description",
          uwe."animeId" AS "resourceId",
          COALESCE(ca."title", (uat."animeSnapshot"->>'title'), 'Anime') AS "resourceTitle",
          COALESCE(ca."cover", (uat."animeSnapshot"->>'cover'), NULL) AS "resourceCover",
          'anime' AS "resourceType",
          json_build_object(
            'episodeId', uwe."episodeId",
            'episodeNumber', uwe."episodeNumber",
            'origin', uwe."origin",
            'status', CASE WHEN $3::boolean = true THEN uat."status" ELSE NULL END
          )::text AS "metadata"
        FROM "user_watched_episode" uwe
        LEFT JOIN "catalog_anime" ca ON ca."id" = uwe."animeId" AND ca."archived_at" IS NULL
        LEFT JOIN "user_anime_tracking" uat ON uat."userId" = uwe."userId" AND uat."animeId" = uwe."animeId"
        WHERE uwe."userId" = $1
          AND (
            $8::timestamptz IS NULL
            OR uwe."watchedAt" < $8::timestamptz
            OR (uwe."watchedAt" = $8::timestamptz AND ('watched:' || uwe."animeId" || ':' || uwe."episodeId" || ':' || to_char(uwe."watchedAt" at time zone 'UTC', 'YYYYMMDDHH24MISSMS')) < $9::text)
          )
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
        ORDER BY uwe."watchedAt" DESC
        LIMIT $5
      )

      UNION ALL

      -- 2. Anime adicionado ao acompanhamento (consolidado)
      (
        SELECT
          'tracking_add:' || uat."animeId" || ':' || to_char(uat."createdAt" at time zone 'UTC', 'YYYYMMDDHH24MISSMS') AS "id",
          'tracking_added' AS "type",
          uat."createdAt" AS "createdAt",
          CASE
            WHEN uat."status" = 'completed' THEN
              CASE
                WHEN uat."episodesWatched" > 0 THEN 'Completou ' || COALESCE(ca."title", (uat."animeSnapshot"->>'title'), 'o anime') || ' no episódio ' || uat."episodesWatched" || '.'
                ELSE 'Completou ' || COALESCE(ca."title", (uat."animeSnapshot"->>'title'), 'o anime') || '.'
              END
            WHEN uat."status" = 'on_hold' THEN
              CASE
                WHEN uat."episodesWatched" > 0 THEN 'Colocou ' || COALESCE(ca."title", (uat."animeSnapshot"->>'title'), 'o anime') || ' em espera no episódio ' || uat."episodesWatched" || '.'
                ELSE 'Colocou ' || COALESCE(ca."title", (uat."animeSnapshot"->>'title'), 'o anime') || ' em espera.'
              END
            WHEN uat."status" = 'dropped' THEN
              CASE
                WHEN uat."episodesWatched" > 0 THEN 'Abandonou ' || COALESCE(ca."title", (uat."animeSnapshot"->>'title'), 'o anime') || ' no episódio ' || uat."episodesWatched" || '.'
                ELSE 'Abandonou ' || COALESCE(ca."title", (uat."animeSnapshot"->>'title'), 'o anime') || '.'
              END
            WHEN uat."status" = 'watching' THEN
              CASE
                WHEN uat."episodesWatched" > 0 THEN 'Atualizou o progresso de ' || COALESCE(ca."title", (uat."animeSnapshot"->>'title'), 'o anime') || ' para o episódio ' || uat."episodesWatched" || '.'
                ELSE 'Começou a assistir ' || COALESCE(ca."title", (uat."animeSnapshot"->>'title'), 'o anime') || '.'
              END
            WHEN uat."status" = 'planning' THEN
              'Adicionou ' || COALESCE(ca."title", (uat."animeSnapshot"->>'title'), 'o anime') || ' à lista de interesse.'
            ELSE 'Atualizou acompanhamento de ' || COALESCE(ca."title", (uat."animeSnapshot"->>'title'), 'o anime') || '.'
          END AS "description",
          uat."animeId" AS "resourceId",
          COALESCE(ca."title", (uat."animeSnapshot"->>'title'), 'Anime') AS "resourceTitle",
          COALESCE(ca."cover", (uat."animeSnapshot"->>'cover'), NULL) AS "resourceCover",
          'anime' AS "resourceType",
          json_build_object(
            'status', uat."status",
            'score', uat."score",
            'episodeNumber', uat."episodesWatched",
            'episodesWatched', uat."episodesWatched"
          )::text AS "metadata"
        FROM "user_anime_tracking" uat
        LEFT JOIN "catalog_anime" ca ON ca."id" = uat."animeId" AND ca."archived_at" IS NULL
        WHERE uat."userId" = $1
          AND ($3::boolean = true)
          AND (
            $8::timestamptz IS NULL
            OR uat."createdAt" < $8::timestamptz
            OR (uat."createdAt" = $8::timestamptz AND ('tracking_add:' || uat."animeId" || ':' || to_char(uat."createdAt" at time zone 'UTC', 'YYYYMMDDHH24MISSMS')) < $9::text)
          )
        ORDER BY uat."createdAt" DESC
        LIMIT $5
      )

      UNION ALL

      -- 3. Favoritos adicionados
      (
        SELECT
          'fav:' || uf."id" AS "id",
          'favorite_added' AS "type",
          uf."createdAt" AS "createdAt",
          CASE uf."targetType"
            WHEN 'anime' THEN 'Adicionou anime aos favoritos'
            WHEN 'character' THEN 'Adicionou personagem aos favoritos'
            WHEN 'studio' THEN 'Adicionou estúdio aos favoritos'
            WHEN 'company' THEN 'Adicionou produtora aos favoritos'
            WHEN 'person' THEN 'Adicionou pessoa aos favoritos'
            ELSE 'Adicionou aos favoritos'
          END AS "description",
          COALESCE(uf."animeId", uf."characterId", uf."studioId", uf."companyId", uf."personId") AS "resourceId",
          COALESCE(ca."title", (uf."animeSnapshot"->>'title'), cc."name", cs."name", cco."name", cp."name", 'Favorito') AS "resourceTitle",
          COALESCE(ca."cover", (uf."animeSnapshot"->>'cover'), cc."imageUrl", cs."logoUrl", cco."logoUrl", cp."imageUrl", NULL) AS "resourceCover",
          uf."targetType" AS "resourceType",
          json_build_object(
            'targetType', uf."targetType"
          )::text AS "metadata"
        FROM "user_favorite" uf
        LEFT JOIN "catalog_anime" ca ON ca."id" = uf."animeId" AND ca."archived_at" IS NULL
        LEFT JOIN "catalog_character" cc ON cc."id" = uf."characterId"
        LEFT JOIN "catalog_studio" cs ON cs."id" = uf."studioId"
        LEFT JOIN "catalog_company" cco ON cco."id" = uf."companyId"
        LEFT JOIN "catalog_person" cp ON cp."id" = uf."personId"
        WHERE uf."userId" = $1
          AND ($4::boolean = true)
          AND (
            $8::timestamptz IS NULL
            OR uf."createdAt" < $8::timestamptz
            OR (uf."createdAt" = $8::timestamptz AND ('fav:' || uf."id") < $9::text)
          )
        ORDER BY uf."createdAt" DESC
        LIMIT $5
      )

      UNION ALL

      -- 4. Criação de lista personalizada
      (
        SELECT
          'list_create:' || ucl."id" AS "id",
          'list_created' AS "type",
          ucl."createdAt" AS "createdAt",
          'Criou a lista "' || ucl."title" || '"' AS "description",
          ucl."id" AS "resourceId",
          ucl."title" AS "resourceTitle",
          NULL AS "resourceCover",
          'list' AS "resourceType",
          json_build_object(
            'listId', ucl."id",
            'isPublic', ucl."isPublic"
          )::text AS "metadata"
        FROM "user_custom_list" ucl
        WHERE ucl."userId" = $1
          AND ($3::boolean = true)
          AND ($2::boolean = true OR ucl."isPublic" = true)
          AND (
            $8::timestamptz IS NULL
            OR ucl."createdAt" < $8::timestamptz
            OR (ucl."createdAt" = $8::timestamptz AND ('list_create:' || ucl."id") < $9::text)
          )
        ORDER BY ucl."createdAt" DESC
        LIMIT $5
      )

      UNION ALL

      -- 5. Adição de anime a uma lista personalizada
      (
        SELECT
          'list_item:' || ucli."listId" || ':' || ucli."animeId" AS "id",
          'list_item_added' AS "type",
          ucli."addedAt" AS "createdAt",
          'Adicionou à lista "' || ucl."title" || '"' AS "description",
          ucli."animeId" AS "resourceId",
          COALESCE(ca."title", (ucli."animeSnapshot"->>'title'), 'Anime') AS "resourceTitle",
          COALESCE(ca."cover", (ucli."animeSnapshot"->>'cover'), NULL) AS "resourceCover",
          'anime' AS "resourceType",
          json_build_object(
            'listId', ucl."id",
            'listTitle', ucl."title"
          )::text AS "metadata"
        FROM "user_custom_list_item" ucli
        INNER JOIN "user_custom_list" ucl ON ucl."id" = ucli."listId"
        LEFT JOIN "catalog_anime" ca ON ca."id" = ucli."animeId" AND ca."archived_at" IS NULL
        WHERE ucl."userId" = $1
          AND ($3::boolean = true)
          AND ($2::boolean = true OR ucl."isPublic" = true)
          AND (
            $8::timestamptz IS NULL
            OR ucli."addedAt" < $8::timestamptz
            OR (ucli."addedAt" = $8::timestamptz AND ('list_item:' || ucli."listId" || ':' || ucli."animeId") < $9::text)
          )
        ORDER BY ucli."addedAt" DESC
        LIMIT $5
      )
    )
    SELECT
      "id",
      "type",
      "createdAt",
      "description",
      "resourceId",
      "resourceTitle",
      "resourceCover",
      "resourceType",
      "metadata"
    FROM user_activities
    ORDER BY "createdAt" DESC, "id" DESC
    LIMIT $6 OFFSET $7;
  `;

  const rows = await sql.query<{
    id: string;
    type: ActivityType;
    createdAt: Date | string;
    description: string;
    resourceId: string;
    resourceTitle: string;
    resourceCover: string | null;
    resourceType: "anime" | "list" | "character" | "studio" | "company" | "person";
    metadata: string | null;
  }>(selectQuery, [
    targetUserId,
    isOwner,
    canViewLists,
    canViewFavorites,
    branchLimit,
    safeLimit,
    cursorCreatedAt ? 0 : offset,
    cursorCreatedAt,
    cursorId,
  ]);

  // Se safePage === 1 e retornou menos que o limite, ou se for preview / contagem desativada,
  // evita a execução onerosa de countQuery com varredura completa do histórico
  let total: number;
  const shouldSkipCount =
    isPreview ||
    options?.includeCount === false ||
    Boolean(cursorCreatedAt) ||
    (safePage === 1 && rows.length < safeLimit);

  if (shouldSkipCount) {
    total = rows.length;
  } else {
    const countQuery = `
      WITH user_activities AS (
        SELECT uwe."watchedAt" AS "createdAt"
        FROM "user_watched_episode" uwe
        WHERE uwe."userId" = $1 AND uwe."origin" = 'playback'

        UNION ALL

        SELECT uat."createdAt" AS "createdAt"
        FROM "user_anime_tracking" uat
        WHERE uat."userId" = $1 AND ($3::boolean = true)

        UNION ALL

        SELECT uf."createdAt" AS "createdAt"
        FROM "user_favorite" uf
        WHERE uf."userId" = $1 AND ($4::boolean = true)

        UNION ALL

        SELECT ucl."createdAt" AS "createdAt"
        FROM "user_custom_list" ucl
        WHERE ucl."userId" = $1 AND ($3::boolean = true) AND ($2::boolean = true OR ucl."isPublic" = true)

        UNION ALL

        SELECT ucli."addedAt" AS "createdAt"
        FROM "user_custom_list_item" ucli
        INNER JOIN "user_custom_list" ucl ON ucl."id" = ucli."listId"
        WHERE ucl."userId" = $1 AND ($3::boolean = true) AND ($2::boolean = true OR ucl."isPublic" = true)
      )
      SELECT count(*)::int AS total FROM user_activities;
    `;

    const countRes = await sql.query<{ total: number }>(countQuery, [
      targetUserId,
      isOwner,
      canViewLists,
      canViewFavorites,
    ]);
    total = Number(countRes[0]?.total || 0);
  }

  const totalPages = Math.ceil(total / safeLimit) || 1;
  const hasMore = cursorCreatedAt
    ? rows.length >= safeLimit
    : safePage < totalPages || rows.length >= safeLimit;

  let nextCursor: string | null = null;
  if (rows.length > 0 && rows.length >= safeLimit) {
    const lastRow = rows[rows.length - 1];
    const lastDate =
      lastRow.createdAt instanceof Date
        ? lastRow.createdAt.toISOString()
        : String(lastRow.createdAt);
    nextCursor = `${lastDate}_${lastRow.id}`;
  }

  const animeActivityIds = rows
    .filter((r) => r.resourceType === "anime" && r.resourceId)
    .map((r) => r.resourceId);
  const activityMetaMap =
    animeActivityIds.length > 0
      ? await resolveCatalogMetadataMap(sql, animeActivityIds)
      : new Map();

  const items: UserActivityItem[] = rows.map((r) => {
    let parsedMetadata = undefined;
    if (r.metadata) {
      try {
        parsedMetadata =
          typeof r.metadata === "string" ? JSON.parse(r.metadata) : r.metadata;
      } catch {
        parsedMetadata = undefined;
      }
    }

    const resolvedMeta =
      r.resourceType === "anime" ? activityMetaMap.get(r.resourceId) : undefined;

    let resourceTitle = r.resourceTitle || "Item";
    let resourceCover = r.resourceCover || null;
    let resourceId = r.resourceId;

    if (r.resourceType === "anime") {
      if (resolvedMeta?.isActive) {
        resourceId = resolvedMeta.canonicalId;
        resourceTitle = resolvedMeta.title || resourceTitle;
        resourceCover = resolvedMeta.cover || resourceCover;
      } else if (
        resolvedMeta &&
        (!resourceTitle || resourceTitle === "Anime" || resourceTitle === "Favorito")
      ) {
        resourceTitle = resolvedMeta.title || resourceTitle;
        resourceCover = resolvedMeta.cover || resourceCover;
      }
    } else if (r.resourceType === "studio") {
      resourceCover = resolveStudioProfileImage({
        id: resourceId,
        name: resourceTitle,
        dbLogoUrl: resourceCover,
      }).src;
    }

    if (
      r.resourceType === "anime" &&
      (!resourceTitle || resourceTitle === "Anime" || resourceTitle === "Favorito")
    ) {
      const fallback = FALLBACK_ANIMES.find((a) => a.id === resourceId || a.id === r.resourceId);
      if (fallback) {
        resourceTitle =
          fallback.titles?.romaji ||
          fallback.titles?.english ||
          fallback.titles?.native ||
          resourceTitle;
        resourceCover = fallback.cover || resourceCover;
      }
    }

    return {
      id: r.id,
      type: r.type,
      createdAt:
        r.createdAt instanceof Date
          ? r.createdAt.toISOString()
          : String(r.createdAt),
      description: r.description,
      resourceId,
      resourceTitle,
      resourceCover,
      resourceType: r.resourceType,
      metadata: parsedMetadata,
    };
  });

  return {
    items,
    total,
    page: safePage,
    limit: safeLimit,
    totalPages,
    hasMore,
    nextCursor,
  };
}

export const getMyActivities = createServerFn({
  method: "GET",
})
  .middleware([authMiddleware])
  .validator((d?: { page?: number; limit?: number; includeCount?: boolean; preview?: boolean; cursor?: string }) => d)
  .handler(async ({ context, data }) => {
    const sql = await getSql();
    return executeGetUserActivities(
      sql,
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

    const sql = await getSql();
    const privacy = await evaluateUserPrivacy(sql, userId, viewerUserId);
    if (!privacy.canViewHistory) {
      throw new Error("A atividade deste perfil é privada.");
    }

    return executeGetUserActivities(
      sql,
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

  // 1. CORE: Usuários bloqueados mútuos envolvendo target e viewer
  const [blockedSet, viewerBlockedSet] = await Promise.all([
    getMutualBlockedUserIds(sql, targetUserId, viewerUserId),
    viewerUserId ? getBlockedUserIds(sql, viewerUserId) : Promise.resolve(new Set<string>()),
  ]);
  const blockedList = Array.from(blockedSet);

  // 2. SOCIAL: Contagem e IDs paginados dos seguidores
  const socialSql = socialSqlOverride ?? (await getSocialSql());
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

      const sql = await getSql();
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

  // 1. CORE: Bloqueados
  const [blockedSet, viewerBlockedSet] = await Promise.all([
    getMutualBlockedUserIds(sql, targetUserId, viewerUserId),
    viewerUserId ? getBlockedUserIds(sql, viewerUserId) : Promise.resolve(new Set<string>()),
  ]);
  const blockedList = Array.from(blockedSet);

  // 2. SOCIAL: Contagem e IDs paginados de quem target segue
  const socialSql = socialSqlOverride ?? (await getSocialSql());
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

      const sql = await getSql();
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
  sql: Sql | null,
  userId: string,
  data: UpdateProfileInput,
  options?: {
    authSqlOverride?: Sql | null;
    profileSqlOverride?: Sql;
    socialSqlOverride?: Sql;
    commentsSqlOverride?: Sql;
  },
): Promise<UserProfile> {
  const [profileSql, authSql] = await Promise.all([
    resolveProfileSql(options?.profileSqlOverride),
    resolveProfileAuthUserSql({ authSqlOverride: options?.authSqlOverride }),
  ]);

  // 1. Obter perfil (PROFILE) e identidade auth (CORE2 quando configurado) sem exigir consulta ao CORE antigo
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
    `,
    authSql
      ? authSql<{
          name: string | null;
          email: string | null;
          image: string | null;
        }>`
          select "name", "email", "image"
          from "user"
          where "id" = ${userId}
          limit 1
        `
      : Promise.resolve([]),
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

  // 9. Salvar na tabela "profile" do banco PROFILE com upsert no userId autenticado (fonte autoritativa do perfil)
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

  // 10. Sincronizar na tabela "user" (CORE2 / Better Auth) quando configurada, sem depender do CORE antigo
  if (authSql) {
    await authSql`
      update "user"
      set
        "name" = ${finalName || "Membro"},
        "image" = ${finalAvatar},
        "updatedAt" = CURRENT_TIMESTAMP
      where "id" = ${userId}
    `;
  }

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
    try {
      const resolveCoreSql = createLazyCoreSqlResolver(sql);
      const [{ deleteUnreferencedBlobsSafely }, coreSql] = await Promise.all([
        import("@/lib/storage/blob-cleanup.server"),
        resolveCoreSql(),
      ]);
      await deleteUnreferencedBlobsSafely(replacedMediaUrls, {
        sql: coreSql,
        profileSql,
        reason: "profile_update",
      });
    } catch {
      // fail-open: falha na limpeza do Blob nunca bloqueia o salvamento do perfil
    }
  }

  const commentCount = await getSafeUserCommentCount(
    userId,
    options?.commentsSqlOverride,
  );

  let followersCount = 0;
  let followingCount = 0;
  try {
    const resolveCoreSql = createLazyCoreSqlResolver(sql);
    const [socialSql, coreSql] = await Promise.all([
      options?.socialSqlOverride
        ? Promise.resolve(options.socialSqlOverride)
        : getSocialSql(),
      resolveCoreSql(),
    ]);
    const blockedSet = await getBlockedUserIds(coreSql, userId);
    const blockedList = Array.from(blockedSet);
    const [fCount, ingCount] = await Promise.all([
      socialCountFollowers(socialSql, userId, blockedList),
      socialCountFollowing(socialSql, userId, blockedList),
    ]);
    followersCount = fCount;
    followingCount = ingCount;
  } catch {
    // Fail-closed / fail-safe: devolve 0 se SOCIAL ou user_block do CORE estiverem indisponíveis
  }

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
    .handler(async ({ context, data }) => {
      return executeUpdateProfile(null, context.userId, data);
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

  // Bloqueio mútuo e direcional em CORE
  const blockRows = await sql<{
    isBlockedByMe: boolean;
    isBlockedByTarget: boolean;
  }>`
    select
      exists (
        select 1 from "user_block"
        where "blockerId" = ${viewerId} and "blockedId" = ${targetId}
      ) as "isBlockedByMe",
      exists (
        select 1 from "user_block"
        where "blockerId" = ${targetId} and "blockedId" = ${viewerId}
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
  const socialSql = socialSqlOverride ?? (await getSocialSql());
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
    const sql = await getSql();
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
    const sql = await getSql();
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
    const sql = await getSql();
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
    const sql = await getSql();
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
    const sql = await getSql();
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
    const sql = await getSql();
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
    const sql = await getSql();
    const socialSql = await getSocialSql();

    const blockedIds = await getBlockedUserIds(sql, ownerId);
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
    const sql = await getSql();
    const socialSql = await getSocialSql();

    const blockedIds = await getBlockedUserIds(sql, viewerId);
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
    const sql = await getSql();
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
export async function executeBlockUser(
  sql: Sql,
  blockerId: string,
  targetId: string,
  socialSqlOverride?: Sql,
  operationId?: string,
) {
  assertTransactionalSocialOverride(socialSqlOverride);
  const validatedOperationId = validateSocialOperationId(
    operationId,
    "operationId",
  );

  if (blockerId === targetId) {
    throw new Error("Você não pode bloquear a si próprio.");
  }

  // 1. Validar a existência do usuário de destino no CORE e obter cliente SOCIAL
  const userCheck = await sql<{ id: string }>`
    select "id" from "user" where "id" = ${targetId} limit 1
  `;
  if (!userCheck[0]) {
    throw new Error("Usuário alvo não encontrado.");
  }
  const socialSql = socialSqlOverride ?? (await getSocialSql());

  // 2. Capturar watermark MVCC (read-only sem lock) dos follows comprometidos no SOCIAL
  //    antes de persistir o bloqueio no CORE.
  const preExistingFollows = await capturePreBlockFollowWatermark(
    socialSql,
    blockerId,
    targetId,
  );

  // 3. Transação CORE: grava `user_block`, incrementa `user_block_generations`,
  //    limpa notificações mútuas e registra evento durável na `core_social_outbox_events`.
  const { event } = await recordCoreBlockWithOutboxInCoreTx(sql, {
    blockerId,
    targetId,
    operationId: validatedOperationId,
    preExistingFollows,
  });

  // 4. Despacha imediatamente o evento do outbox CORE -> SOCIAL (propagando erros no
  //    caminho síncrono enquanto a tentativa durável permanece salva no CORE para retry/cron).
  await dispatchCoreBlockOutboxEventById(event.id, {
    coreSqlOverride: sql,
    socialSqlOverride: socialSql,
    throwOnError: true,
  });

  return {
    success: true,
    message: "Usuário bloqueado com sucesso.",
  };
}

export async function executeUnblockUser(
  sql: Sql,
  blockerId: string,
  targetId: string,
  socialSqlOverride?: Sql,
) {
  assertTransactionalSocialOverride(socialSqlOverride);
  if (blockerId === targetId) {
    throw new Error("Operação inválida.");
  }

  // Remove `user_block` e marca `user_block_generations.active = false` sem resetar a geração monotônica
  const unblockState = await recordCoreUnblockInCoreTx(sql, {
    blockerId,
    targetId,
  });

  // Propagação best-effort para social_block_fences no SOCIAL (fallback seguro mantido
  // via revalidação CORE dentro da transação SOCIAL + reconciliador)
  if (
    unblockState.generation > 0 &&
    (socialSqlOverride !== undefined || readSocialDatabaseUrl() !== undefined)
  ) {
    try {
      const pendingRows = await sql<{ payload: unknown }>`
        SELECT "payload"
        FROM "core_social_outbox_events"
        WHERE "blockerId" = ${blockerId.trim()}
          AND "blockedId" = ${targetId.trim()}
          AND "blockGeneration" = ${unblockState.generation}
          AND "status" IN ('pending', 'failed', 'processing')
        ORDER BY "createdAt" DESC
        LIMIT 1
      `;
      const pendingPreExistingFollows = pendingRows[0]
        ? parsePreExistingFollowsFromPayload(pendingRows[0].payload)
        : undefined;

      await syncSocialBlockFenceOnUnblock({
        blockerId,
        targetUserId: targetId,
        blockGeneration: unblockState.generation,
        pendingPreExistingFollows,
        coreSqlOverride: sql,
        socialSqlOverride,
      });
    } catch {
      // Non-fatal: a checagem CORE in-tx em socialFollowUser/socialAcceptFollowRequest/socialClearFollowRequestsOnBlock
      // continua sendo a verdade autoritativa caso o SOCIAL esteja temporariamente indisponível.
    }
  }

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
  sql: Sql,
  userId: string,
  profileSqlOverride?: Sql,
): Promise<BlockedUserItem[]> {
  const rows = await sql<{
    userId: string;
    userName: string | null;
    userImage: string | null;
    blockedAt: string;
  }>`
    select
      b."blockedId" as "userId",
      u."name" as "userName",
      u."image" as "userImage",
      to_char(b."createdAt" at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "blockedAt"
    from "user_block" b
    inner join "user" u on u."id" = b."blockedId"
    where b."blockerId" = ${userId}
    order by b."createdAt" desc
  `;

  const profileMap = await fetchProfileMapByUserIds(
    rows.map((r) => r.userId),
    profileSqlOverride,
  );

  return rows.map((r) => {
    const prof = profileMap.get(r.userId);
    const nick = prof?.nick ?? r.userName ?? "usuario";
    const name = prof?.displayName ?? r.userName ?? "Usuário";
    const image = prof?.avatarUrl ?? r.userImage ?? null;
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
  sql: Sql,
  viewerId: string,
  targetId: string,
): Promise<UserBlockStatus> {
  const rows = await sql<{
    isBlockedByMe: boolean;
    isBlockedByTarget: boolean;
  }>`
    select
      exists(
        select 1 from "user_block"
        where "blockerId" = ${viewerId} and "blockedId" = ${targetId}
      ) as "isBlockedByMe",
      exists(
        select 1 from "user_block"
        where "blockerId" = ${targetId} and "blockedId" = ${viewerId}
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
    const sql = await getSql();
    return executeBlockUser(
      sql,
      context.userId,
      data.targetUserId,
      undefined,
      data.operationId,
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
    const sql = await getSql();
    return executeUnblockUser(sql, context.userId, data.targetUserId);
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
    const sql = await getSql();
    return executeGetMyBlockedUsers(sql, context.userId);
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
    const sql = await getSql();
    return executeGetUserBlockStatus(sql, context.userId, data.targetUserId);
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
          and not exists (
            select 1 from "user_block" ub
            where (ub."blockerId" = ${viewerUserId} and ub."blockedId" = u."id")
               or (ub."blockerId" = u."id" and ub."blockedId" = ${viewerUserId})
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

  if (coreCandidates.length === 0) {
    return [];
  }

  // 3. Hidratar dados visuais/privacidade do PROFILE para todos os candidatos do CORE
  const profileMap = await fetchProfileMapByUserIds(
    coreCandidates.map((c) => c.userId),
    profileSql,
  );

  // 4. Ordenar de forma idêntica à ordenação SQL original e paginar
  const merged = coreCandidates.map((u) => {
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
    const socialSql = socialSqlOverride ?? (await getSocialSql());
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

    const sql = await getSql();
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
  const actorRows = await sql<{ email: string | null; role: string | null }>`
    select u."email", p."role"
    from "user" u
    left join "profile" p on p."userId" = u."id"
    where u."id" = ${actor.userId}
    limit 1
  `;
  const actorRow = actorRows[0];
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

  const profileSql = await resolveProfileSql(profileSqlOverride);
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
    const sql = await getSql();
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
  sql: Sql,
  ownerId: string,
  socialSqlOverride?: Sql,
): Promise<{ count: number }> {
  const socialSql = socialSqlOverride ?? (await getSocialSql());
  const blockedIds = await getBlockedUserIds(sql, ownerId);
  const rows =
    blockedIds.size > 0
      ? await socialSql<{ count: string }>`
          select count(*)::text as count
          from "user_follow_request" r
          where r."targetId" = ${ownerId}
            and r."status" = 'pending'
            and not (r."requesterId" = any(${Array.from(blockedIds)}::text[]))
        `
      : await socialSql<{ count: string }>`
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
    const sql = await getSql();
    return executeGetReceivedFollowRequestsCount(sql, context.userId);
  });





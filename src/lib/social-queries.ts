import type { Sql } from "@/lib/db";
import { getSql } from "@/lib/db";
import { getSocialSql } from "@/lib/social-db";

export interface HydratedProfileData {
  userId: string;
  nick: string;
  name: string;
  image: string | null;
  isVerified: boolean;
  verifiedBlue: boolean;
}

/**
 * Fetch blocked user IDs for a given user from CORE (both incoming and outgoing blocks).
 */
export async function getBlockedUserIds(
  coreSql: Sql,
  userId: string,
): Promise<Set<string>> {
  if (!userId) return new Set();
  const rows = await coreSql<{ otherId: string }>`
    SELECT CASE WHEN "blockerId" = ${userId} THEN "blockedId" ELSE "blockerId" END AS "otherId"
    FROM "user_block"
    WHERE "blockerId" = ${userId} OR "blockedId" = ${userId}
  `;
  return new Set(rows.map((r) => r.otherId).filter(Boolean));
}

/**
 * Fetch mutual blocked user IDs involving userA or userB from CORE.
 */
export async function getMutualBlockedUserIds(
  coreSql: Sql,
  userA: string,
  userB?: string | null,
): Promise<Set<string>> {
  const ids = [userA, userB].filter(Boolean) as string[];
  if (ids.length === 0) return new Set();

  const rows = await coreSql<{ blockerId: string; blockedId: string }>`
    SELECT "blockerId", "blockedId"
    FROM "user_block"
    WHERE "blockerId" = ANY(${ids}::text[]) OR "blockedId" = ANY(${ids}::text[])
  `;
  const blocked = new Set<string>();
  for (const r of rows) {
    if (ids.includes(r.blockerId)) blocked.add(r.blockedId);
    if (ids.includes(r.blockedId)) blocked.add(r.blockerId);
  }
  return blocked;
}

/**
 * Hydrate user profiles from CORE for a list of user IDs in a single query (Index Scan).
 */
export async function hydrateProfilesFromCore(
  coreSql: Sql,
  userIds: string[],
): Promise<Map<string, HydratedProfileData>> {
  const map = new Map<string, HydratedProfileData>();
  const cleanIds = Array.from(new Set(userIds.filter((id): id is string => Boolean(id) && id.trim().length > 0)));
  if (cleanIds.length === 0) return map;

  try {
    const rows = await coreSql<{
      userId: string;
      nick: string | null;
      name: string | null;
      image: string | null;
      isVerified: boolean | null;
      verifiedBlue: boolean | null;
    }>`
      SELECT
        u."id" AS "userId",
        coalesce(p."nick", u."id") AS "nick",
        coalesce(p."displayName", u."name", 'Usuário') AS "name",
        coalesce(p."avatarUrl", u."image") AS "image",
        coalesce(p."isVerified", false) AS "isVerified",
        coalesce(p."verifiedBlue", false) AS "verifiedBlue"
      FROM "user" u
      LEFT JOIN "profile" p ON p."userId" = u."id"
      WHERE u."id" = ANY(${cleanIds}::text[])
    `;

    for (const r of rows) {
      map.set(r.userId, {
        userId: r.userId,
        nick: r.nick || r.userId,
        name: r.name || "Usuário",
        image: r.image,
        isVerified: Boolean(r.isVerified),
        verifiedBlue: Boolean(r.verifiedBlue),
      });
    }
  } catch {
    // Fallback if verifiedBlue column does not exist
    const rows = await coreSql<{
      userId: string;
      nick: string | null;
      name: string | null;
      image: string | null;
      isVerified: boolean | null;
    }>`
      SELECT
        u."id" AS "userId",
        coalesce(p."nick", u."id") AS "nick",
        coalesce(p."displayName", u."name", 'Usuário') AS "name",
        coalesce(p."avatarUrl", u."image") AS "image",
        coalesce(p."isVerified", false) AS "isVerified"
      FROM "user" u
      LEFT JOIN "profile" p ON p."userId" = u."id"
      WHERE u."id" = ANY(${cleanIds}::text[])
    `;

    for (const r of rows) {
      map.set(r.userId, {
        userId: r.userId,
        nick: r.nick || r.userId,
        name: r.name || "Usuário",
        image: r.image,
        isVerified: Boolean(r.isVerified),
        verifiedBlue: false,
      });
    }
  }

  return map;
}

/**
 * Count followers in SOCIAL excluding blocked user IDs.
 */
export async function socialCountFollowers(
  socialSql: Sql,
  targetUserId: string,
  blockedIds: string[] = [],
): Promise<number> {
  const cleanTarget = targetUserId.trim();
  if (!cleanTarget) return 0;

  const rows =
    blockedIds.length > 0
      ? await socialSql<{ count: string }>`
          SELECT count(*)::text AS count
          FROM "user_follow"
          WHERE "followingId" = ${cleanTarget}
            AND NOT ("followerId" = ANY(${blockedIds}::text[]))
        `
      : await socialSql<{ count: string }>`
          SELECT count(*)::text AS count
          FROM "user_follow"
          WHERE "followingId" = ${cleanTarget}
        `;
  return Number(rows[0]?.count ?? "0");
}

/**
 * Count following in SOCIAL excluding blocked user IDs.
 */
export async function socialCountFollowing(
  socialSql: Sql,
  followerId: string,
  blockedIds: string[] = [],
): Promise<number> {
  const cleanFollower = followerId.trim();
  if (!cleanFollower) return 0;

  const rows =
    blockedIds.length > 0
      ? await socialSql<{ count: string }>`
          SELECT count(*)::text AS count
          FROM "user_follow"
          WHERE "followerId" = ${cleanFollower}
            AND NOT ("followingId" = ANY(${blockedIds}::text[]))
        `
      : await socialSql<{ count: string }>`
          SELECT count(*)::text AS count
          FROM "user_follow"
          WHERE "followerId" = ${cleanFollower}
        `;
  return Number(rows[0]?.count ?? "0");
}

/**
 * Get paginated follower IDs from SOCIAL.
 */
export async function socialGetFollowerIds(
  socialSql: Sql,
  targetUserId: string,
  blockedIds: string[],
  limit: number,
  offset: number,
): Promise<{ followerId: string; createdAt: string | Date }[]> {
  const cleanTarget = targetUserId.trim();
  if (!cleanTarget) return [];

  const rows =
    blockedIds.length > 0
      ? await socialSql<{ followerId: string; createdAt: string | Date }>`
          SELECT "followerId", "createdAt"
          FROM "user_follow"
          WHERE "followingId" = ${cleanTarget}
            AND NOT ("followerId" = ANY(${blockedIds}::text[]))
          ORDER BY "createdAt" DESC, "followerId" DESC
          LIMIT ${limit} OFFSET ${offset}
        `
      : await socialSql<{ followerId: string; createdAt: string | Date }>`
          SELECT "followerId", "createdAt"
          FROM "user_follow"
          WHERE "followingId" = ${cleanTarget}
          ORDER BY "createdAt" DESC, "followerId" DESC
          LIMIT ${limit} OFFSET ${offset}
        `;

  return rows;
}

/**
 * Get paginated following IDs from SOCIAL.
 */
export async function socialGetFollowingIds(
  socialSql: Sql,
  followerId: string,
  blockedIds: string[],
  limit: number,
  offset: number,
): Promise<{ followingId: string; createdAt: string | Date }[]> {
  const cleanFollower = followerId.trim();
  if (!cleanFollower) return [];

  const rows =
    blockedIds.length > 0
      ? await socialSql<{ followingId: string; createdAt: string | Date }>`
          SELECT "followingId", "createdAt"
          FROM "user_follow"
          WHERE "followerId" = ${cleanFollower}
            AND NOT ("followingId" = ANY(${blockedIds}::text[]))
          ORDER BY "createdAt" DESC, "followingId" DESC
          LIMIT ${limit} OFFSET ${offset}
        `
      : await socialSql<{ followingId: string; createdAt: string | Date }>`
          SELECT "followingId", "createdAt"
          FROM "user_follow"
          WHERE "followerId" = ${cleanFollower}
          ORDER BY "createdAt" DESC, "followingId" DESC
          LIMIT ${limit} OFFSET ${offset}
        `;

  return rows;
}

/**
 * Check if followerId follows followingId in SOCIAL.
 */
export async function socialIsFollowing(
  socialSql: Sql,
  followerId: string | null | undefined,
  followingId: string | null | undefined,
): Promise<boolean> {
  const f = followerId?.trim();
  const t = followingId?.trim();
  if (!f || !t || f === t) return false;

  const rows = await socialSql<{ exists: boolean }>`
    SELECT EXISTS (
      SELECT 1 FROM "user_follow"
      WHERE "followerId" = ${f} AND "followingId" = ${t}
    ) AS "exists"
  `;
  return Boolean(rows[0]?.exists);
}

/**
 * Check if requesterId has a pending request to targetId in SOCIAL.
 */
export async function socialHasPendingRequest(
  socialSql: Sql,
  requesterId: string | null | undefined,
  targetId: string | null | undefined,
): Promise<boolean> {
  const r = requesterId?.trim();
  const t = targetId?.trim();
  if (!r || !t || r === t) return false;

  const rows = await socialSql<{ exists: boolean }>`
    SELECT EXISTS (
      SELECT 1 FROM "user_follow_request"
      WHERE "requesterId" = ${r} AND "targetId" = ${t} AND "status" = 'pending'
    ) AS "exists"
  `;
  return Boolean(rows[0]?.exists);
}

/**
 * Given candidate IDs, returns the subset that followerId follows.
 */
export async function socialFilterFollowingSet(
  socialSql: Sql,
  followerId: string | null | undefined,
  candidateIds: string[],
): Promise<Set<string>> {
  const set = new Set<string>();
  const f = followerId?.trim();
  const cleanCandidates = Array.from(new Set(candidateIds.filter((id) => Boolean(id) && id !== f)));
  if (!f || cleanCandidates.length === 0) return set;

  const rows = await socialSql<{ followingId: string }>`
    SELECT "followingId"
    FROM "user_follow"
    WHERE "followerId" = ${f}
      AND "followingId" = ANY(${cleanCandidates}::text[])
  `;
  for (const r of rows) {
    if (r.followingId) set.add(r.followingId);
  }
  return set;
}

/**
 * Given candidate IDs, returns the subset that follow followingId.
 */
export async function socialFilterFollowersSet(
  socialSql: Sql,
  followingId: string | null | undefined,
  candidateIds: string[],
): Promise<Set<string>> {
  const set = new Set<string>();
  const t = followingId?.trim();
  const cleanCandidates = Array.from(new Set(candidateIds.filter((id) => Boolean(id) && id !== t)));
  if (!t || cleanCandidates.length === 0) return set;

  const rows = await socialSql<{ followerId: string }>`
    SELECT "followerId"
    FROM "user_follow"
    WHERE "followingId" = ${t}
      AND "followerId" = ANY(${cleanCandidates}::text[])
  `;
  for (const r of rows) {
    if (r.followerId) set.add(r.followerId);
  }
  return set;
}

/**
 * Given candidate IDs, returns the subset to whom requesterId has a pending follow request.
 */
export async function socialFilterPendingRequestsSet(
  socialSql: Sql,
  requesterId: string | null | undefined,
  candidateIds: string[],
): Promise<Set<string>> {
  const set = new Set<string>();
  const r = requesterId?.trim();
  const cleanCandidates = Array.from(new Set(candidateIds.filter((id) => Boolean(id) && id !== r)));
  if (!r || cleanCandidates.length === 0) return set;

  const rows = await socialSql<{ targetId: string }>`
    SELECT "targetId"
    FROM "user_follow_request"
    WHERE "requesterId" = ${r}
      AND "targetId" = ANY(${cleanCandidates}::text[])
      AND "status" = 'pending'
  `;
  for (const row of rows) {
    if (row.targetId) set.add(row.targetId);
  }
  return set;
}

/**
 * Retrieve received follow requests from SOCIAL excluding blocked users.
 */
export async function socialGetReceivedFollowRequests(
  socialSql: Sql,
  targetId: string,
  blockedIds: string[] = [],
): Promise<{
  requesterId: string;
  targetId: string;
  status: "pending" | "rejected";
  createdAt: string;
  updatedAt: string;
}[]> {
  const cleanTarget = targetId.trim();
  if (!cleanTarget) return [];

  const rows =
    blockedIds.length > 0
      ? await socialSql<{
          requesterId: string;
          targetId: string;
          status: "pending" | "rejected";
          createdAt: string;
          updatedAt: string;
        }>`
          SELECT "requesterId", "targetId", "status", "createdAt"::text, "updatedAt"::text
          FROM "user_follow_request"
          WHERE "targetId" = ${cleanTarget}
            AND "status" = 'pending'
            AND NOT ("requesterId" = ANY(${blockedIds}::text[]))
          ORDER BY "createdAt" DESC
        `
      : await socialSql<{
          requesterId: string;
          targetId: string;
          status: "pending" | "rejected";
          createdAt: string;
          updatedAt: string;
        }>`
          SELECT "requesterId", "targetId", "status", "createdAt"::text, "updatedAt"::text
          FROM "user_follow_request"
          WHERE "targetId" = ${cleanTarget}
            AND "status" = 'pending'
          ORDER BY "createdAt" DESC
        `;

  return rows;
}

/**
 * Retrieve sent follow requests from SOCIAL excluding blocked users.
 */
export async function socialGetSentFollowRequests(
  socialSql: Sql,
  requesterId: string,
  blockedIds: string[] = [],
): Promise<{
  requesterId: string;
  targetId: string;
  status: "pending" | "rejected";
  createdAt: string;
  updatedAt: string;
}[]> {
  const cleanRequester = requesterId.trim();
  if (!cleanRequester) return [];

  const rows =
    blockedIds.length > 0
      ? await socialSql<{
          requesterId: string;
          targetId: string;
          status: "pending" | "rejected";
          createdAt: string;
          updatedAt: string;
        }>`
          SELECT "requesterId", "targetId", "status", "createdAt"::text, "updatedAt"::text
          FROM "user_follow_request"
          WHERE "requesterId" = ${cleanRequester}
            AND "status" = 'pending'
            AND NOT ("targetId" = ANY(${blockedIds}::text[]))
          ORDER BY "createdAt" DESC
        `
      : await socialSql<{
          requesterId: string;
          targetId: string;
          status: "pending" | "rejected";
          createdAt: string;
          updatedAt: string;
        }>`
          SELECT "requesterId", "targetId", "status", "createdAt"::text, "updatedAt"::text
          FROM "user_follow_request"
          WHERE "requesterId" = ${cleanRequester}
            AND "status" = 'pending'
          ORDER BY "createdAt" DESC
        `;

  return rows;
}

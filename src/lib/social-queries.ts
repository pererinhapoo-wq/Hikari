import type { Sql } from "@/lib/db";
import { fetchProfileMapByUserIds } from "@/lib/profile-db";

export interface HydratedProfileData {
  userId: string;
  nick: string;
  name: string;
  image: string | null;
  isVerified: boolean;
  verifiedBlue: boolean;
  allowFollowers: boolean;
}

/**
 * Lista bloqueios ativos nas duas direções. SOCIAL é a fonte autoritativa do runtime.
 */
export async function getBlockedUserIds(
  socialSql: Sql,
  userId: string,
): Promise<Set<string>> {
  const cleanUserId = userId.trim();
  if (!cleanUserId) return new Set();
  const rows = await socialSql<{ otherId: string }>`
    SELECT CASE
      WHEN "blockerId" = ${cleanUserId} THEN "blockedId"
      ELSE "blockerId"
    END AS "otherId"
    FROM "social_block_fences"
    WHERE "active" = true
      AND ("blockerId" = ${cleanUserId} OR "blockedId" = ${cleanUserId})
  `;
  return new Set(rows.map((r) => r.otherId).filter(Boolean));
}

/**
 * Verifica um par de usuários nas duas direções com uma única consulta pontual.
 */
export async function isBlockedEitherDirection(
  socialSql: Sql,
  userA: string,
  userB: string,
): Promise<boolean> {
  const cleanA = userA.trim();
  const cleanB = userB.trim();
  if (!cleanA || !cleanB || cleanA === cleanB) return false;
  const rows = await socialSql<{ blocked: boolean }>`
    SELECT EXISTS (
      SELECT 1
      FROM "social_block_fences"
      WHERE "active" = true
        AND (
          ("blockerId" = ${cleanA} AND "blockedId" = ${cleanB})
          OR
          ("blockerId" = ${cleanB} AND "blockedId" = ${cleanA})
        )
    ) AS blocked
  `;
  return Boolean(rows[0]?.blocked);
}

/**
 * Lista todos os usuários bloqueados que envolvem userA ou userB no SOCIAL.
 */
export async function getMutualBlockedUserIds(
  socialSql: Sql,
  userA: string,
  userB?: string | null,
): Promise<Set<string>> {
  const ids = [userA, userB].filter((id): id is string => Boolean(id && id.trim())).map((id) => id.trim());
  if (ids.length === 0) return new Set();

  const rows = await socialSql<{ blockerId: string; blockedId: string }>`
    SELECT "blockerId", "blockedId"
    FROM "social_block_fences"
    WHERE "active" = true
      AND ("blockerId" = ANY(${ids}::text[]) OR "blockedId" = ANY(${ids}::text[]))
  `;
  const blocked = new Set<string>();
  for (const r of rows) {
    if (ids.includes(r.blockerId)) blocked.add(r.blockedId);
    if (ids.includes(r.blockedId)) blocked.add(r.blockerId);
  }
  return blocked;
}

/**
 * Hydrate user profiles from CORE ("user") + PROFILE ("profile") without cross-DB JOINs.
 */
export async function hydrateProfilesFromCore(
  coreSql: Sql,
  userIds: string[],
  profileSqlOverride?: Sql,
): Promise<Map<string, HydratedProfileData>> {
  const map = new Map<string, HydratedProfileData>();
  const cleanIds = Array.from(
    new Set(userIds.filter((id): id is string => Boolean(id) && id.trim().length > 0)),
  );
  if (cleanIds.length === 0) return map;

  const [userRows, profileMap] = await Promise.all([
    coreSql<{
      userId: string;
      name: string | null;
      image: string | null;
    }>`
      SELECT
        u."id" AS "userId",
        u."name",
        u."image"
      FROM "user" u
      WHERE u."id" = ANY(${cleanIds}::text[])
    `,
    fetchProfileMapByUserIds(cleanIds, profileSqlOverride),
  ]);

  for (const u of userRows) {
    const prof = profileMap.get(u.userId);
    map.set(u.userId, {
      userId: u.userId,
      nick: prof?.nick || u.userId,
      name: prof?.displayName || u.name || "Usuário",
      image: prof?.avatarUrl || u.image || null,
      isVerified: Boolean(prof?.isVerified),
      verifiedBlue: Boolean(prof?.verifiedBlue),
      allowFollowers: prof?.allowFollowers ?? true,
    });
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

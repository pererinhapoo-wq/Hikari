import type { Sql } from "./db";
import {
  assertTransactionalDbOverride,
  getNeonDatabaseSql,
  readDatabaseEnvUrl,
  verifyDatabaseIntegrity,
  withDatabaseTransaction,
} from "./db-registry";
import type { DatabaseIntegrityResult } from "./db-types";

export function readProfileDatabaseUrl(
  envObj: Record<string, string | undefined> = typeof process !== "undefined"
    ? process.env
    : {},
): string | undefined {
  return readDatabaseEnvUrl("profile", envObj);
}

/**
 * Get the server-only SQL client for the independent Neon Profile database.
 * Requires `DATABASE_URL_PROFILE`. Does not fall back to `DATABASE_URL`.
 */
export async function getProfileSql(): Promise<Sql> {
  if (typeof window !== "undefined") {
    throw new Error(
      "@/lib/profile-db is server-only — call getProfileSql() from a server function or route handler, never from client code.",
    );
  }
  return getNeonDatabaseSql("profile");
}

export function assertTransactionalProfileOverride(
  profileSqlOverride?: Sql,
): void {
  assertTransactionalDbOverride("profileSqlOverride", profileSqlOverride);
}

export async function withProfileTransaction<T>(
  fn: (tx: Sql) => Promise<T>,
  profileSqlOverride?: Sql,
): Promise<T> {
  if (typeof window !== "undefined") {
    throw new Error(
      "@/lib/profile-db is server-only — call withProfileTransaction() on the server.",
    );
  }
  return withDatabaseTransaction("profile", fn, profileSqlOverride);
}

export async function verifyProfileDbIntegrity(options?: {
  sqlOverride?: Sql;
  envObj?: Record<string, string | undefined>;
}): Promise<DatabaseIntegrityResult> {
  return verifyDatabaseIntegrity("profile", options);
}

export type ProfilePrivacyLevel = "public" | "followers" | "private";
export type ProfileAccountType = "public" | "private";

export interface ProfilePrivacyFields {
  accountType: ProfileAccountType;
  allowFollowers: boolean;
  privacyLists: ProfilePrivacyLevel;
  privacyFavorites: ProfilePrivacyLevel;
  privacyHistory: ProfilePrivacyLevel;
  privacyComments: ProfilePrivacyLevel;
  privacyFollowers: ProfilePrivacyLevel;
}

export const DEFAULT_PROFILE_PRIVACY: ProfilePrivacyFields = {
  accountType: "public",
  allowFollowers: true,
  privacyLists: "public",
  privacyFavorites: "public",
  privacyHistory: "public",
  privacyComments: "public",
  privacyFollowers: "public",
};

export interface ProfileRecord extends ProfilePrivacyFields {
  userId: string;
  nick: string | null;
  displayName: string | null;
  bio: string | null;
  favorites: string | null;
  avatarUrl: string | null;
  bannerUrl: string | null;
  isVerified: boolean;
  verifiedBlue: boolean;
  badgeH: boolean;
  badgeAdmin: boolean;
  badgeNexus: boolean;
  createdAt?: string | Date | null;
  updatedAt?: string | Date | null;
}

export interface ProfileIdentityRow {
  userId: string;
  nick: string | null;
  displayName: string | null;
  avatarUrl: string | null;
}

/**
 * Resolve o cliente SQL do banco PROFILE.
 * Aceita apenas override explícito (para testes isolados) ou `getProfileSql()`.
 * Nunca faz fallback silencioso para CORE.
 */
export async function resolveProfileSql(profileSqlOverride?: Sql): Promise<Sql> {
  if (profileSqlOverride) {
    return profileSqlOverride;
  }
  return getProfileSql();
}

function normalizePrivacyLevel(value: unknown): ProfilePrivacyLevel {
  return value === "followers" || value === "private" ? value : "public";
}

function normalizeAccountType(value: unknown): ProfileAccountType {
  return value === "private" ? "private" : "public";
}

function normalizeProfileRecord(row: Record<string, unknown>): ProfileRecord {
  return {
    userId: String(row.userId ?? ""),
    nick: typeof row.nick === "string" ? row.nick : null,
    displayName: typeof row.displayName === "string" ? row.displayName : null,
    bio: typeof row.bio === "string" ? row.bio : null,
    favorites: typeof row.favorites === "string" ? row.favorites : null,
    avatarUrl: typeof row.avatarUrl === "string" ? row.avatarUrl : null,
    bannerUrl: typeof row.bannerUrl === "string" ? row.bannerUrl : null,
    accountType: normalizeAccountType(row.accountType),
    allowFollowers: row.allowFollowers !== false,
    privacyLists: normalizePrivacyLevel(row.privacyLists),
    privacyFavorites: normalizePrivacyLevel(row.privacyFavorites),
    privacyHistory: normalizePrivacyLevel(row.privacyHistory),
    privacyComments: normalizePrivacyLevel(row.privacyComments),
    privacyFollowers: normalizePrivacyLevel(row.privacyFollowers),
    isVerified: Boolean(row.isVerified),
    verifiedBlue: Boolean(row.verifiedBlue),
    badgeH: Boolean(row.badgeH),
    badgeAdmin: Boolean(row.badgeAdmin),
    badgeNexus: Boolean(row.badgeNexus),
    createdAt: (row.createdAt as string | Date | null | undefined) ?? null,
    updatedAt: (row.updatedAt as string | Date | null | undefined) ?? null,
  };
}

function isMissingVerifiedBlueOnlyError(err: unknown): boolean {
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
  if (code !== "42703" && !/column\b.*\bdoes not exist/i.test(message)) {
    return false;
  }
  return /\bverifiedblue\b/i.test(message) && !/\b(badgeh|badgeadmin|badgenexus)\b/i.test(message);
}

function isMissingOptionalProfileColumnsError(err: unknown): boolean {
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
  if (code !== "42703" && !/column\b.*\bdoes not exist/i.test(message)) {
    return false;
  }
  return /\b(verifiedblue|badgeh|badgeadmin|badgenexus)\b/i.test(message);
}

export async function fetchProfileMapByUserIds(
  userIds: string[],
  profileSqlOverride?: Sql,
): Promise<Map<string, ProfileRecord>> {
  const uniqueIds = Array.from(
    new Set(userIds.filter((id) => typeof id === "string" && id.trim().length > 0)),
  );
  const map = new Map<string, ProfileRecord>();
  if (uniqueIds.length === 0) {
    return map;
  }

  const profileSql = await resolveProfileSql(profileSqlOverride);
  let rows: Record<string, unknown>[];
  try {
    rows = await profileSql.query<Record<string, unknown>>(
      `SELECT
         "userId",
         "nick",
         "displayName",
         "bio",
         "favorites",
         "avatarUrl",
         "bannerUrl",
         COALESCE("accountType", 'public') AS "accountType",
         COALESCE("allowFollowers", true) AS "allowFollowers",
         COALESCE("privacyLists", 'public') AS "privacyLists",
         COALESCE("privacyFavorites", 'public') AS "privacyFavorites",
         COALESCE("privacyHistory", 'public') AS "privacyHistory",
         COALESCE("privacyComments", 'public') AS "privacyComments",
         COALESCE("privacyFollowers", 'public') AS "privacyFollowers",
         COALESCE("isVerified", false) AS "isVerified",
         COALESCE("verifiedBlue", false) AS "verifiedBlue",
         COALESCE("badgeH", false) AS "badgeH",
         COALESCE("badgeAdmin", false) AS "badgeAdmin",
         COALESCE("badgeNexus", false) AS "badgeNexus",
         "createdAt",
         "updatedAt"
       FROM "profile"
       WHERE "userId" = ANY($1::text[]);`,
      [uniqueIds],
    );
  } catch (err) {
    if (isMissingVerifiedBlueOnlyError(err)) {
      try {
        rows = await profileSql.query<Record<string, unknown>>(
          `SELECT
             "userId",
             "nick",
             "displayName",
             "bio",
             "favorites",
             "avatarUrl",
             "bannerUrl",
             COALESCE("accountType", 'public') AS "accountType",
             COALESCE("allowFollowers", true) AS "allowFollowers",
             COALESCE("privacyLists", 'public') AS "privacyLists",
             COALESCE("privacyFavorites", 'public') AS "privacyFavorites",
             COALESCE("privacyHistory", 'public') AS "privacyHistory",
             COALESCE("privacyComments", 'public') AS "privacyComments",
             COALESCE("privacyFollowers", 'public') AS "privacyFollowers",
             COALESCE("isVerified", false) AS "isVerified",
             false AS "verifiedBlue",
             COALESCE("badgeH", false) AS "badgeH",
             COALESCE("badgeAdmin", false) AS "badgeAdmin",
             COALESCE("badgeNexus", false) AS "badgeNexus",
             "createdAt",
             "updatedAt"
           FROM "profile"
           WHERE "userId" = ANY($1::text[]);`,
          [uniqueIds],
        );
      } catch (badgeErr) {
        if (!isMissingOptionalProfileColumnsError(badgeErr)) {
          throw badgeErr;
        }
        rows = await profileSql.query<Record<string, unknown>>(
          `SELECT
             "userId",
             "nick",
             "displayName",
             "bio",
             "favorites",
             "avatarUrl",
             "bannerUrl",
             COALESCE("accountType", 'public') AS "accountType",
             COALESCE("allowFollowers", true) AS "allowFollowers",
             COALESCE("privacyLists", 'public') AS "privacyLists",
             COALESCE("privacyFavorites", 'public') AS "privacyFavorites",
             COALESCE("privacyHistory", 'public') AS "privacyHistory",
             COALESCE("privacyComments", 'public') AS "privacyComments",
             COALESCE("privacyFollowers", 'public') AS "privacyFollowers",
             COALESCE("isVerified", false) AS "isVerified",
             false AS "verifiedBlue",
             false AS "badgeH",
             false AS "badgeAdmin",
             false AS "badgeNexus",
             "createdAt",
             "updatedAt"
           FROM "profile"
           WHERE "userId" = ANY($1::text[]);`,
          [uniqueIds],
        );
      }
    } else if (isMissingOptionalProfileColumnsError(err)) {
      rows = await profileSql.query<Record<string, unknown>>(
        `SELECT
           "userId",
           "nick",
           "displayName",
           "bio",
           "favorites",
           "avatarUrl",
           "bannerUrl",
           COALESCE("accountType", 'public') AS "accountType",
           COALESCE("allowFollowers", true) AS "allowFollowers",
           COALESCE("privacyLists", 'public') AS "privacyLists",
           COALESCE("privacyFavorites", 'public') AS "privacyFavorites",
           COALESCE("privacyHistory", 'public') AS "privacyHistory",
           COALESCE("privacyComments", 'public') AS "privacyComments",
           COALESCE("privacyFollowers", 'public') AS "privacyFollowers",
           COALESCE("isVerified", false) AS "isVerified",
           false AS "verifiedBlue",
           false AS "badgeH",
           false AS "badgeAdmin",
           false AS "badgeNexus",
           "createdAt",
           "updatedAt"
         FROM "profile"
         WHERE "userId" = ANY($1::text[]);`,
        [uniqueIds],
      );
    } else {
      throw err;
    }
  }

  for (const row of rows) {
    const rec = normalizeProfileRecord(row);
    if (rec.userId) {
      map.set(rec.userId, rec);
    }
  }
  return map;
}

export async function fetchProfileByUserId(
  userId: string,
  profileSqlOverride?: Sql,
): Promise<ProfileRecord | null> {
  if (!userId) return null;
  const map = await fetchProfileMapByUserIds([userId], profileSqlOverride);
  return map.get(userId) ?? null;
}

export async function fetchProfileIdentityByUserId(
  userId: string,
  profileSqlOverride?: Sql,
): Promise<ProfileIdentityRow | null> {
  if (!userId) return null;
  const profileSql = await resolveProfileSql(profileSqlOverride);
  const rows = await profileSql.query<ProfileIdentityRow>(
    `SELECT "userId", "nick", "displayName", "avatarUrl"
     FROM "profile"
     WHERE "userId" = $1
     LIMIT 1;`,
    [userId],
  );
  return rows[0] ?? null;
}

export async function fetchProfilePrivacyByUserId(
  userId: string,
  profileSqlOverride?: Sql,
): Promise<ProfilePrivacyFields> {
  if (!userId) {
    return { ...DEFAULT_PROFILE_PRIVACY };
  }
  const profileSql = await resolveProfileSql(profileSqlOverride);
  const rows = await profileSql.query<Partial<ProfilePrivacyFields>>(
    `SELECT
       COALESCE("accountType", 'public') AS "accountType",
       COALESCE("allowFollowers", true) AS "allowFollowers",
       COALESCE("privacyLists", 'public') AS "privacyLists",
       COALESCE("privacyFavorites", 'public') AS "privacyFavorites",
       COALESCE("privacyHistory", 'public') AS "privacyHistory",
       COALESCE("privacyComments", 'public') AS "privacyComments",
       COALESCE("privacyFollowers", 'public') AS "privacyFollowers"
     FROM "profile"
     WHERE "userId" = $1
     LIMIT 1;`,
    [userId],
  );
  const row = rows[0];
  if (!row) {
    return { ...DEFAULT_PROFILE_PRIVACY };
  }
  return {
    accountType: normalizeAccountType(row.accountType),
    allowFollowers: row.allowFollowers !== false,
    privacyLists: normalizePrivacyLevel(row.privacyLists),
    privacyFavorites: normalizePrivacyLevel(row.privacyFavorites),
    privacyHistory: normalizePrivacyLevel(row.privacyHistory),
    privacyComments: normalizePrivacyLevel(row.privacyComments),
    privacyFollowers: normalizePrivacyLevel(row.privacyFollowers),
  };
}

export async function fetchProfileUserIdByNick(
  nick: string,
  profileSqlOverride?: Sql,
): Promise<string | null> {
  const clean = nick.trim();
  if (!clean) return null;
  const profileSql = await resolveProfileSql(profileSqlOverride);
  const rows = await profileSql.query<{ userId: string }>(
    `SELECT "userId"
     FROM "profile"
     WHERE lower("nick") = lower($1)
     LIMIT 1;`,
    [clean],
  );
  return rows[0]?.userId ?? null;
}

export async function fetchProfileUserIdsByNicks(
  nicks: string[],
  profileSqlOverride?: Sql,
): Promise<Map<string, string>> {
  const cleanNicks = Array.from(
    new Set(
      nicks
        .map((n) => n.trim().toLowerCase())
        .filter((n) => n.length > 0),
    ),
  );
  const result = new Map<string, string>();
  if (cleanNicks.length === 0) {
    return result;
  }
  const profileSql = await resolveProfileSql(profileSqlOverride);
  const rows = await profileSql.query<{ userId: string; lowerNick: string }>(
    `SELECT "userId", lower("nick") AS "lowerNick"
     FROM "profile"
     WHERE "nick" IS NOT NULL
       AND lower("nick") = ANY($1::text[]);`,
    [cleanNicks],
  );
  for (const row of rows) {
    if (row.lowerNick && row.userId) {
      result.set(row.lowerNick, row.userId);
    }
  }
  return result;
}


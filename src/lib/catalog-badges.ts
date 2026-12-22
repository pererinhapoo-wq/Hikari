import type { Sql } from "@/lib/db";
import { getHikariAdminSql } from "@/lib/hikari-admin-db.server";
import {
  invalidateHomePublicEpisodesCache,
  invalidateHomePublicEpisodesCacheAsync,
} from "@/lib/home-episodes";
import {
  invalidateHomeRecentlyAddedAllScopesAsync,
  invalidateHomeRecentlyAddedCache,
} from "@/lib/home-recently-added.server";
import {
  getRedisCatalogBadges,
  setRedisCatalogBadges,
  invalidateRedisCatalogBadges,
  scheduleRedisBackgroundWrite,
  type RedisEvalClient,
  type RedisInvalidationResult,
} from "@/lib/redis";
import {
  normalizeAnimeRecentBadges,
  type AnimeRecentBadges,
} from "@/lib/types";
export type { AnimeRecentBadges };

export const ANIME_RECENT_BADGES_KEY_PREFIX = "anime_recent_badges:";

export interface StoredAnimeRecentBadgesRecord {
  animeId: string;
  anilistId?: number | null;
  malId?: number | null;
  kitsuId?: number | null;
  lancamento: boolean;
  novo: boolean;
  final: boolean;
  updatedAt?: number;
  deleted?: boolean;
}

export interface AnimeRecentBadgesLookup {
  byId: Map<string, AnimeRecentBadges>;
  byAnilistId: Map<number, AnimeRecentBadges>;
  byMalId: Map<number, AnimeRecentBadges>;
  byKitsuId: Map<number, AnimeRecentBadges>;
}

export function buildAnimeRecentBadgesKey(animeId: string): string {
  const cleanId = animeId.trim();
  const full = `${ANIME_RECENT_BADGES_KEY_PREFIX}${cleanId}`;
  return full.length <= 128 ? full : full.slice(0, 128);
}

function parseStoredRecord(
  key: string,
  rawValue: string,
): StoredAnimeRecentBadgesRecord | null {
  try {
    const parsed = JSON.parse(rawValue) as Partial<StoredAnimeRecentBadgesRecord>;
    if (!parsed || typeof parsed !== "object") return null;
    const keyAnimeId = key.startsWith(ANIME_RECENT_BADGES_KEY_PREFIX)
      ? key.slice(ANIME_RECENT_BADGES_KEY_PREFIX.length)
      : "";
    const animeId =
      typeof parsed.animeId === "string" && parsed.animeId.trim()
        ? parsed.animeId.trim()
        : keyAnimeId;
    if (!animeId) return null;

    const badges = normalizeAnimeRecentBadges(parsed);
    return {
      animeId,
      anilistId:
        typeof parsed.anilistId === "number" && Number.isFinite(parsed.anilistId)
          ? parsed.anilistId
          : null,
      malId:
        typeof parsed.malId === "number" && Number.isFinite(parsed.malId)
          ? parsed.malId
          : null,
      kitsuId:
        typeof parsed.kitsuId === "number" && Number.isFinite(parsed.kitsuId)
          ? parsed.kitsuId
          : null,
      lancamento: badges.lancamento,
      novo: badges.novo,
      final: badges.final,
      updatedAt:
        typeof parsed.updatedAt === "number" && Number.isFinite(parsed.updatedAt)
          ? parsed.updatedAt
          : undefined,
      ...(parsed.deleted === true ? { deleted: true } : {}),
    };
  } catch {
    return null;
  }
}

let cachedBadgesResult: { data: AnimeRecentBadgesLookup; timestamp: number } | null = null;
let badgesInFlightPromise: Promise<AnimeRecentBadgesLookup> | null = null;
const BADGES_CACHE_TTL_MS = 3 * 60 * 1000; // 3 minutos

export function mergeStoredAnimeRecentBadgesRows(
  adminRows: Array<{ key: string; value: string }>,
  legacyRows: Array<{ key: string; value: string }>,
): Array<{ key: string; value: string }> {
  const adminKeys = new Set(adminRows.map((row) => row.key));
  return [
    ...adminRows,
    ...legacyRows.filter((row) => !adminKeys.has(row.key)),
  ];
}

export function buildAnimeRecentBadgesLookupFromRows(
  rows: Array<{ key: string; value: string }>,
): AnimeRecentBadgesLookup {
  const lookup: AnimeRecentBadgesLookup = {
    byId: new Map(),
    byAnilistId: new Map(),
    byMalId: new Map(),
    byKitsuId: new Map(),
  };
  for (const row of rows ?? []) {
    const record = parseStoredRecord(row.key, row.value);
    if (!record || record.deleted) continue;
    const badges = normalizeAnimeRecentBadges(record);
    lookup.byId.set(record.animeId, badges);
    if (record.anilistId && record.anilistId > 0 && !lookup.byAnilistId.has(record.anilistId)) {
      lookup.byAnilistId.set(record.anilistId, badges);
    }
    if (record.malId && record.malId > 0 && !lookup.byMalId.has(record.malId)) {
      lookup.byMalId.set(record.malId, badges);
    }
    if (record.kitsuId && record.kitsuId > 0 && !lookup.byKitsuId.has(record.kitsuId)) {
      lookup.byKitsuId.set(record.kitsuId, badges);
    }
  }
  return lookup;
}

export function invalidateAnimeRecentBadgesCache(options?: {
  redisOverride?: RedisEvalClient | null;
}): void {
  cachedBadgesResult = null;
  badgesInFlightPromise = null;
  invalidateHomePublicEpisodesCache();
  invalidateHomeRecentlyAddedCache({ redisOverride: options?.redisOverride });
  void invalidateRedisCatalogBadges(options?.redisOverride).catch(() => {});
}

export async function invalidateAnimeRecentBadgesCacheAsync(
  redisOverride?: RedisEvalClient | null,
): Promise<RedisInvalidationResult> {
  cachedBadgesResult = null;
  badgesInFlightPromise = null;
  const settled = await Promise.allSettled([
    invalidateRedisCatalogBadges(redisOverride),
    invalidateHomePublicEpisodesCacheAsync({
      skipHeroAndTrending: false,
      redisOverride,
    }),
    invalidateHomeRecentlyAddedAllScopesAsync(redisOverride),
  ]);
  const errors: string[] = [];
  for (const res of settled) {
    if (res.status === "rejected") {
      errors.push(res.reason instanceof Error ? res.reason.message : String(res.reason));
    } else if (res.value && !res.value.ok) {
      errors.push(res.value.error || "Falha ao invalidar cache de selos");
    }
  }
  return errors.length > 0 ? { ok: false, error: errors.join("; ") } : { ok: true };
}

async function readBadgeRows(
  sql: Sql,
  table: "catalog_anime_recent_badges",
): Promise<Array<{ key: string; value: string }>> {
  return sql.query<{ key: string; value: string }>(
    `SELECT "key", "value"
     FROM "${table}"
     WHERE "key" LIKE $1;`,
    [`${ANIME_RECENT_BADGES_KEY_PREFIX}%`],
  );
}

export async function loadAllAnimeRecentBadgesFromDb(options?: {
  sqlOverride?: Sql;
  skipCache?: boolean;
}): Promise<AnimeRecentBadgesLookup> {
  const now = Date.now();
  if (
    !options?.skipCache &&
    !options?.sqlOverride &&
    cachedBadgesResult &&
    now - cachedBadgesResult.timestamp < BADGES_CACHE_TTL_MS
  ) {
    return cachedBadgesResult.data;
  }

  if (!options?.skipCache && !options?.sqlOverride && badgesInFlightPromise) {
    return badgesInFlightPromise;
  }

  const runLoad = async (): Promise<AnimeRecentBadgesLookup> => {
    try {
      if (!options?.skipCache && !options?.sqlOverride) {
        const redisRows = await getRedisCatalogBadges();
        if (Array.isArray(redisRows)) {
          const lookup = buildAnimeRecentBadgesLookupFromRows(redisRows);
          cachedBadgesResult = {
            data: lookup,
            timestamp: Date.now(),
          };
          return lookup;
        }
      }

      const adminSql = options?.sqlOverride ?? (await getHikariAdminSql());
      const adminRows = await readBadgeRows(
        adminSql,
        "catalog_anime_recent_badges",
      );
      const validRows = Array.isArray(adminRows) ? adminRows : [];

      if (!options?.sqlOverride) {
        scheduleRedisBackgroundWrite(
          setRedisCatalogBadges(validRows),
          "setRedisCatalogBadges",
        );
      }

      const lookup = buildAnimeRecentBadgesLookupFromRows(validRows);
      if (!options?.sqlOverride) {
        cachedBadgesResult = {
          data: lookup,
          timestamp: Date.now(),
        };
      }
      return lookup;
    } catch (err) {
      console.warn("[catalog-badges] Falha ao carregar selos do HIKARI ADMIN:", err);
      throw err instanceof Error ? err : new Error(String(err));
    } finally {
      if (!options?.skipCache && !options?.sqlOverride) {
        badgesInFlightPromise = null;
      }
    }
  };

  if (options?.skipCache || options?.sqlOverride) {
    return runLoad();
  }

  badgesInFlightPromise = runLoad();
  return badgesInFlightPromise;
}

export function findAnimeRecentBadgesInLookup(
  lookup: AnimeRecentBadgesLookup,
  ids: {
    id?: string | null;
    serverCatalogId?: string | null;
    anilistId?: number | null;
    malId?: number | null;
    kitsuId?: number | null;
    allowExternalFallback?: boolean;
  },
): AnimeRecentBadges | null {
  const directCandidates = [ids.id, ids.serverCatalogId].filter(
    (v): v is string => typeof v === "string" && Boolean(v.trim()),
  );
  for (const cid of directCandidates) {
    const found = lookup.byId.get(cid.trim());
    if (found) return found;
  }

  if (ids.allowExternalFallback === false) {
    return null;
  }

  if (typeof ids.anilistId === "number" && ids.anilistId > 0) {
    const found = lookup.byAnilistId.get(ids.anilistId);
    if (found) return found;
  }
  if (typeof ids.malId === "number" && ids.malId > 0) {
    const found = lookup.byMalId.get(ids.malId);
    if (found) return found;
  }
  if (typeof ids.kitsuId === "number" && ids.kitsuId > 0) {
    const found = lookup.byKitsuId.get(ids.kitsuId);
    if (found) return found;
  }

  return null;
}

export async function loadAnimeRecentBadgesFromDb(ids: {
  id?: string | null;
  serverCatalogId?: string | null;
  anilistId?: number | null;
  malId?: number | null;
  kitsuId?: number | null;
  allowExternalFallback?: boolean;
}): Promise<AnimeRecentBadges | null> {
  const lookup = await loadAllAnimeRecentBadgesFromDb();
  return findAnimeRecentBadgesInLookup(lookup, ids);
}

export async function saveAnimeRecentBadgesToDb(
  input: {
    animeId: string;
    anilistId?: number | null;
    malId?: number | null;
    kitsuId?: number | null;
    badges: Partial<AnimeRecentBadges>;
    previousAliasId?: string | null;
  },
  options?: {
    sqlOverride?: Sql;
    skipCacheInvalidation?: boolean;
  },
): Promise<AnimeRecentBadges> {
  const sql = options?.sqlOverride ?? (await getHikariAdminSql());
  const normalized = normalizeAnimeRecentBadges(input.badges);
  const cleanId = input.animeId.trim();
  const key = buildAnimeRecentBadgesKey(cleanId);

  const record: StoredAnimeRecentBadgesRecord = {
    animeId: cleanId,
    anilistId: input.anilistId ?? null,
    malId: input.malId ?? null,
    kitsuId: input.kitsuId ?? null,
    lancamento: normalized.lancamento,
    novo: normalized.novo,
    final: normalized.final,
    updatedAt: Date.now(),
  };

  await sql.query(
    `INSERT INTO "catalog_anime_recent_badges" ("key", "value", "createdAt", "updatedAt")
     VALUES ($1, $2, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
     ON CONFLICT ("key") DO UPDATE
     SET "value" = EXCLUDED."value", "updatedAt" = CURRENT_TIMESTAMP;`,
    [key, JSON.stringify(record)],
  );

  const prevId = input.previousAliasId?.trim();
  if (prevId && prevId !== cleanId) {
    await writeBadgeTombstone(sql, prevId);
  }

  if (!options?.skipCacheInvalidation) {
    invalidateAnimeRecentBadgesCache();
  }
  return normalized;
}

export async function deleteAnimeRecentBadgesFromDb(
  animeId: string,
  options?: {
    sqlOverride?: Sql;
    skipCacheInvalidation?: boolean;
  },
): Promise<void> {
  const cleanId = animeId?.trim();
  if (!cleanId) return;
  const sql = options?.sqlOverride ?? (await getHikariAdminSql());
  await writeBadgeTombstone(sql, cleanId);
  if (!options?.skipCacheInvalidation) {
    invalidateAnimeRecentBadgesCache();
  }
}

async function writeBadgeTombstone(sql: Sql, animeId: string): Promise<void> {
  const cleanId = animeId.trim();
  if (!cleanId) return;
  const record: StoredAnimeRecentBadgesRecord = {
    animeId: cleanId,
    lancamento: false,
    novo: false,
    final: false,
    updatedAt: Date.now(),
    deleted: true,
  };
  await sql.query(
    `INSERT INTO "catalog_anime_recent_badges" ("key", "value", "createdAt", "updatedAt")
     VALUES ($1, $2, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
     ON CONFLICT ("key") DO UPDATE
     SET "value" = EXCLUDED."value", "updatedAt" = CURRENT_TIMESTAMP;`,
    [buildAnimeRecentBadgesKey(cleanId), JSON.stringify(record)],
  );
}

import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { assertSameSiteRequest, CrossSiteRequestError } from "@/lib/auth/isolation.server";
import { requireAdminUser, AdminGuardError } from "@/lib/auth/admin-guard";
import type { Sql } from "@/lib/db";
import {
  getHikariAdminSql,
  withHikariAdminTransaction,
} from "@/lib/hikari-admin-db.server";
import { invalidateCatalogEpisodesCacheAsync } from "@/lib/catalog-episodes.server";
import { invalidateHomePublicEpisodesCacheAsync } from "@/lib/home-episodes";
import { invalidateHomeRecentlyAddedCacheAsync } from "@/lib/home-recently-added.server";
import {
  findCanonicalCatalogAnime,
  getAllAliasIdsForCanonical,
  mergeEpisodeHistory,
  parseEpisodeHistoryArray,
} from "@/lib/anime-identity";
import { isTursoCatalogSyncEnabled } from "@/lib/turso-catalog-config";

async function resolveSeasonInvalidationAliases(
  sql: Sql,
  animeId: string,
): Promise<string[]> {
  const aliases = new Set<string>([animeId]);
  try {
    const lookup = await findCanonicalCatalogAnime(
      sql,
      { id: animeId },
      { includeUserSnapshotFallback: false },
    );
    if (lookup.canonicalId) {
      aliases.add(lookup.canonicalId);
      const allAliases = await getAllAliasIdsForCanonical(sql, lookup.canonicalId);
      for (const a of allAliases) aliases.add(a);
    }
    if (lookup.row?.anilistId) aliases.add(String(lookup.row.anilistId));
    if (lookup.row?.malId) aliases.add(`mal-${lookup.row.malId}`);
    if (lookup.row?.kitsuId) aliases.add(`kitsu-${lookup.row.kitsuId}`);
  } catch {
    // ignore
  }
  return Array.from(aliases);
}

const seasonDeleteSchema = z.object({
  animeId: z.string().trim().min(1, "animeId é obrigatório").max(128),
  seasonNumber: z.number().int().min(1, "seasonNumber deve ser >= 1"),
});

const seasonPostSchema = z.object({
  animeId: z.string().trim().min(1, "animeId é obrigatório").max(128),
  seasonNumber: z.number().int().min(1, "seasonNumber deve ser >= 1"),
  title: z.string().max(255).optional().nullable(),
  position: z.number().int().min(0).optional().nullable(),
});

export interface CatalogSeasonPostDeps {
  assertSameSite?: () => void;
  requireAdmin?: typeof requireAdminUser;
  getSql?: typeof getHikariAdminSql;
  triggerTursoSync?: typeof import("@/lib/turso-sync.server").triggerReliableTursoCatalogSync;
}

export async function handlePostCatalogSeason(
  { request }: { request: Request },
  deps?: CatalogSeasonPostDeps,
): Promise<Response> {
  try {
    (deps?.assertSameSite ?? assertSameSiteRequest)();
    const adminId = await (deps?.requireAdmin ?? requireAdminUser)(request);

    let rawBody: unknown;
    try {
      rawBody = await request.json();
    } catch {
      return Response.json({ error: "JSON inválido." }, { status: 400 });
    }

    const parsed = seasonPostSchema.safeParse(rawBody);
    if (!parsed.success) {
      const firstError = parsed.error.issues[0]?.message || "Dados inválidos.";
      return Response.json({ error: firstError, details: parsed.error.issues }, { status: 400 });
    }

    const { animeId, seasonNumber, title, position } = parsed.data;
    const sql = await (deps?.getSql ?? getHikariAdminSql)();
    const lookup = await findCanonicalCatalogAnime(
      sql,
      { id: animeId },
      { includeUserSnapshotFallback: false },
    );
    const targetAnimeId = lookup.canonicalId ?? animeId;

    const seasonTitle = title?.trim() || `Temporada ${seasonNumber}`;
    const seasonPos = position ?? seasonNumber - 1;

    await sql.query(
      `INSERT INTO "catalog_season" ("animeId", "number", "title", "position", "createdAt")
       VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP)
       ON CONFLICT ("animeId", "number") DO UPDATE
       SET
         "title" = COALESCE(EXCLUDED."title", "catalog_season"."title"),
         "position" = EXCLUDED."position";`,
      [targetAnimeId, seasonNumber, seasonTitle, seasonPos],
    );

    const invalidationAliases = await resolveSeasonInvalidationAliases(sql, targetAnimeId);
    const epRes = await invalidateCatalogEpisodesCacheAsync(animeId, ...invalidationAliases);
    const homeEpRes = await invalidateHomePublicEpisodesCacheAsync();
    const recentRes = await invalidateHomeRecentlyAddedCacheAsync();
    const { invalidateSitemapCacheAsync } = await import("@/lib/seo");
    const {
      invalidateSelectiveCatalogCachesAsync,
      mergeCacheInvalidationReports,
    } = await import("@/lib/api");
    const sitemapRes = await invalidateSitemapCacheAsync();
    const baseInvalidation = await invalidateSelectiveCatalogCachesAsync(
      "episodes",
      targetAnimeId,
      { extraIds: invalidationAliases },
    );
    const cacheInvalidation = mergeCacheInvalidationReports(baseInvalidation, [
      { domain: "catalog_episodes", result: epRes },
      { domain: "home_episodes", result: homeEpRes },
      { domain: "home_recently_added", result: recentRes },
      { domain: "sitemap", result: sitemapRes },
    ]);

    const triggerSync =
      deps?.triggerTursoSync ??
      (isTursoCatalogSyncEnabled()
        ? (await import("@/lib/turso-sync.server")).triggerReliableTursoCatalogSync
        : undefined);
    if (triggerSync) {
      await triggerSync({
        trigger: "admin_season_post",
        request,
        animeIds: [targetAnimeId, ...invalidationAliases],
      });
    }

    return Response.json({
      ok: true,
      animeId: targetAnimeId,
      seasonNumber,
      cacheInvalidation,
      adminId,
    });
  } catch (err) {
    if (err instanceof CrossSiteRequestError) {
      return Response.json({ error: "Origem cruzada não permitida." }, { status: err.status });
    }
    if (err instanceof AdminGuardError) {
      return Response.json({ error: err.message }, { status: err.status });
    }

    console.error("[api/admin/catalog-season] Erro ao salvar temporada:", err);
    return Response.json(
      { error: "Erro interno ao salvar temporada.", details: String(err) },
      { status: 500 },
    );
  }
}

export const Route = createFileRoute("/api/admin/catalog-season")({
  server: {
    handlers: {
      POST: ({ request }) => handlePostCatalogSeason({ request }),
      DELETE: ({ request }) => handleDeleteCatalogSeason({ request }),
    },
  },
});

export interface CatalogSeasonDeleteDeps {
  assertSameSite?: () => void;
  requireAdmin?: typeof requireAdminUser;
  getSql?: typeof getHikariAdminSql;
  withTransaction?: typeof withHikariAdminTransaction;
  cleanupBlobs?: (
    urls: Array<string | null | undefined>,
    options?: {
      sql?: Sql;
      del?: (urlOrPathname: string | string[], opts?: { token?: string }) => Promise<void>;
      token?: string;
      reason?: string;
    },
  ) => Promise<unknown>;
  del?: (urlOrPathname: string | string[], opts?: { token?: string }) => Promise<void>;
  token?: string;
  triggerTursoSync?: typeof import("@/lib/turso-sync.server").triggerReliableTursoCatalogSync;
}

export async function handleDeleteCatalogSeason(
  { request }: { request: Request },
  deps?: CatalogSeasonDeleteDeps,
): Promise<Response> {
  try {
    (deps?.assertSameSite ?? assertSameSiteRequest)();
    const adminId = await (deps?.requireAdmin ?? requireAdminUser)(request);

    let animeId = "";
    let seasonNumber: number | null = null;

    const url = new URL(request.url);
    const qAnimeId = url.searchParams.get("animeId");
    const qSeasonNumber = url.searchParams.get("seasonNumber");

    if (qAnimeId && qSeasonNumber) {
      animeId = qAnimeId.trim();
      const parsedNum = parseInt(qSeasonNumber, 10);
      if (!isNaN(parsedNum)) seasonNumber = parsedNum;
    } else {
      try {
        const body = await request.json();
        const parsed = seasonDeleteSchema.safeParse(body);
        if (parsed.success) {
          animeId = parsed.data.animeId;
          seasonNumber = parsed.data.seasonNumber;
        }
      } catch {
        // Body vazio ou não JSON
      }
    }

    if (!animeId || seasonNumber === null || seasonNumber < 1) {
      return Response.json(
        { error: "Identificadores 'animeId' e 'seasonNumber' válidos são obrigatórios." },
        { status: 400 },
      );
    }

    const sql = await (deps?.getSql ?? getHikariAdminSql)();
    const lookup = await findCanonicalCatalogAnime(
      sql,
      { id: animeId },
      { includeUserSnapshotFallback: false },
    );
    const targetAnimeId = lookup.canonicalId ?? animeId;

    const { seasonResult, episodeResult } = await (deps?.withTransaction ?? withHikariAdminTransaction)(
      async (tx: Sql) => {
        const seasonEpRows = await tx.query<{
          id: string;
          seasonNumber: number | null;
          number: number;
        }>(
          `SELECT "id", "seasonNumber", "number"
           FROM "catalog_episode"
           WHERE "animeId" = $1 AND "seasonNumber" = $2;`,
          [targetAnimeId, seasonNumber],
        );

        if (seasonEpRows.length > 0) {
          const lookupRow = await tx.query<{ episode_history: unknown }>(
            `SELECT "episode_history" FROM "catalog_anime" WHERE "id" = $1`,
            [targetAnimeId],
          );
          const existingHist = parseEpisodeHistoryArray(lookupRow[0]?.episode_history);
          const newEntries = seasonEpRows.map((ep) => ({
            episodeId: ep.id,
            seasonNumber: Number(ep.seasonNumber ?? seasonNumber),
            number: Number(ep.number),
          }));
          const merged = mergeEpisodeHistory(existingHist, newEntries);
          const mergedJson = JSON.stringify(merged);

          await tx.query(
            `UPDATE "catalog_anime"
             SET "episode_history" = $2::jsonb,
                 "updatedAt" = CURRENT_TIMESTAMP
             WHERE "id" = $1;`,
            [targetAnimeId, mergedJson],
          );

          await tx.query(
            `UPDATE "catalog_anime_id_alias"
             SET "episode_history" = $2::jsonb,
                 "updated_at" = CURRENT_TIMESTAMP
             WHERE "current_id" = $1 OR "old_id" = $1;`,
            [targetAnimeId, mergedJson],
          );
        }

        // 1. Deletar a linha correspondente em catalog_season
        const sRes = await tx.query<{ number: number }>(
          `DELETE FROM "catalog_season"
           WHERE "animeId" = $1 AND "number" = $2
           RETURNING "number";`,
          [targetAnimeId, seasonNumber],
        );

        // 2. Deletar os episódios vinculados a esta temporada em catalog_episode
        const eRes = await tx.query<{ id: string; thumbnail: string | null }>(
          `DELETE FROM "catalog_episode"
           WHERE "animeId" = $1 AND "seasonNumber" = $2
           RETURNING "id", "thumbnail";`,
          [targetAnimeId, seasonNumber],
        );

        return { seasonResult: sRes, episodeResult: eRes };
      },
    );

    const deletedEpIds = episodeResult.map((e) => e.id);
    if (deletedEpIds.length > 0) {
      await sql.query(
        `DELETE FROM "episode_sources" WHERE "episode_id" = ANY($1);`,
        [deletedEpIds],
      );
    }

    const deletedThumbUrls = episodeResult
      .map((e) => e.thumbnail)
      .filter((u): u is string => Boolean(u));
    if (deletedThumbUrls.length > 0) {
      try {
        if (deps?.cleanupBlobs) {
          await deps.cleanupBlobs(deletedThumbUrls, {
            adminSql: sql,
            del: deps.del,
            token: deps.token,
            reason: "catalog_season_delete",
          });
        } else {
          const { deleteUnreferencedBlobsSafely } = await import(
            "@/lib/storage/blob-cleanup.server"
          );
          await deleteUnreferencedBlobsSafely(deletedThumbUrls, {
            adminSql: sql,
            del: deps?.del,
            token: deps?.token,
            reason: "catalog_season_delete",
          });
        }
      } catch {
        // fail-open
      }
    }

    const invalidationAliases = await resolveSeasonInvalidationAliases(sql, targetAnimeId);
    const epRes = await invalidateCatalogEpisodesCacheAsync(animeId, ...invalidationAliases);
    const homeEpRes =
      seasonResult.length > 0 || episodeResult.length > 0
        ? await invalidateHomePublicEpisodesCacheAsync()
        : undefined;
    const recentRes =
      seasonResult.length > 0 || episodeResult.length > 0
        ? await invalidateHomeRecentlyAddedCacheAsync()
        : undefined;
    const { invalidateSitemapCacheAsync } = await import("@/lib/seo");
    const {
      invalidateSelectiveCatalogCachesAsync,
      mergeCacheInvalidationReports,
    } = await import("@/lib/api");
    const sitemapRes = await invalidateSitemapCacheAsync();
    const baseInvalidation = await invalidateSelectiveCatalogCachesAsync(
      "episodes",
      targetAnimeId,
      { extraIds: invalidationAliases },
    );
    const cacheInvalidation = mergeCacheInvalidationReports(baseInvalidation, [
      { domain: "catalog_episodes", result: epRes },
      { domain: "home_episodes", result: homeEpRes },
      { domain: "home_recently_added", result: recentRes },
      { domain: "sitemap", result: sitemapRes },
    ]);

    if (seasonResult.length > 0 || episodeResult.length > 0) {
      const triggerSync =
        deps?.triggerTursoSync ??
        (isTursoCatalogSyncEnabled()
          ? (await import("@/lib/turso-sync.server")).triggerReliableTursoCatalogSync
          : undefined);
      if (triggerSync) {
        await triggerSync({
          trigger: "admin_season_delete",
          request,
          animeIds: invalidationAliases,
          deletedEpisodeIds: deletedEpIds,
          deletedSeasonRefs:
            seasonResult.length > 0
              ? [{ animeId: targetAnimeId, seasonNumber }]
              : undefined,
        });
      }
    }

    return Response.json({
      ok: true,
      animeId: targetAnimeId,
      seasonNumber,
      found: seasonResult.length > 0,
      deletedEpisodesCount: episodeResult.length,
      cacheInvalidation,
      adminId,
    });
  } catch (err) {
    if (err instanceof CrossSiteRequestError) {
      return Response.json({ error: "Origem cruzada não permitida." }, { status: err.status });
    }
    if (err instanceof AdminGuardError) {
      return Response.json({ error: err.message }, { status: err.status });
    }

    console.error("[api/admin/catalog-season] Erro ao excluir temporada:", err);
    return Response.json(
      { error: "Erro interno ao excluir temporada.", details: String(err) },
      { status: 500 },
    );
  }
}


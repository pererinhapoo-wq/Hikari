import { createFileRoute } from "@tanstack/react-router";
import { assertSameSiteRequest, CrossSiteRequestError } from "@/lib/auth/isolation.server";
import { requireAdminUser, AdminGuardError } from "@/lib/auth/admin-guard";
import { getSql, withTransaction } from "@/lib/db";
import { invalidateCatalogEpisodesCacheScopedAsync } from "@/lib/catalog-episodes.server";
import { invalidateHomePublicEpisodesCacheAsync } from "@/lib/home-episodes";
import { invalidateHomeRecentlyAddedCacheAsync } from "@/lib/home-recently-added.server";
import {
  animeAdminPostSchema,
  executeAdminArchiveCatalogAnime,
  executeAdminUpsertCatalogAnime,
  sanitizeAdminCatalogImageUrl,
} from "@/lib/catalog-admin-ops.server";
import {
  findCanonicalCatalogAnime,
  mergeEpisodeHistory,
  parseEpisodeHistoryArray,
} from "@/lib/anime-identity";

import {
  getConfiguredCatalogReadSource,
  isTursoCatalogSyncEnabled,
  type CatalogFeatureFlagEnv,
  type CatalogReadSource,
} from "@/lib/turso-catalog-config";
import type { RedisEvalClient } from "@/lib/redis";
import type { TriggerReliableTursoSyncResult } from "@/lib/turso-sync.server";

export interface CatalogAnimeAdminDeps {
  assertSameSite?: () => void;
  requireAdmin?: typeof requireAdminUser;
  triggerTursoSync?: typeof import("@/lib/turso-sync.server").triggerReliableTursoCatalogSync;
  envOverride?: CatalogFeatureFlagEnv;
  executeUpsert?: typeof executeAdminUpsertCatalogAnime;
  executeArchive?: typeof executeAdminArchiveCatalogAnime;
  redisOverride?: RedisEvalClient | null;
  withTransactionOverride?: typeof withTransaction;
  getSqlOverride?: typeof getSql;
}

export interface AdminTursoSyncSummary {
  neonCommitted: true;
  readSource: CatalogReadSource;
  syncEnabled: boolean;
  triggered: boolean;
  mode: TriggerReliableTursoSyncResult["mode"] | "not_applicable";
  synced: boolean;
  tursoSynced: boolean;
  confirmed: boolean;
  cacheInvalidated: boolean;
  recoveryPending: boolean;
  staleReadRisk: boolean;
  reason?: string;
  changedAnimeIds?: string[];
  failedDomains?: string[];
}

function buildAdminTursoSyncSummary(
  syncOutcome: TriggerReliableTursoSyncResult | undefined,
  envOverride?: CatalogFeatureFlagEnv,
): AdminTursoSyncSummary {
  const readSource =
    syncOutcome?.readSource ?? getConfiguredCatalogReadSource(envOverride);
  const syncEnabled =
    syncOutcome?.syncEnabled ?? isTursoCatalogSyncEnabled(envOverride);

  if (!syncOutcome) {
    return {
      neonCommitted: true,
      readSource,
      syncEnabled,
      triggered: false,
      mode: syncEnabled ? "not_applicable" : "disabled",
      synced: false,
      tursoSynced: false,
      confirmed: false,
      cacheInvalidated: false,
      recoveryPending: false,
      staleReadRisk: readSource === "turso",
      reason: syncEnabled ? "no_changes_to_propagate" : "sync_disabled",
    };
  }

  const confirmed =
    typeof syncOutcome.confirmed === "boolean"
      ? syncOutcome.confirmed
      : syncOutcome.mode === "awaited" &&
        Boolean(syncOutcome.result?.ok) &&
        !syncOutcome.result?.blocked &&
        !syncOutcome.result?.hasMorePending &&
        syncOutcome.result?.cacheInvalidation?.ok !== false;

  const synced =
    typeof syncOutcome.synced === "boolean" ? syncOutcome.synced : confirmed;
  const cacheInvalidated =
    typeof syncOutcome.cacheInvalidated === "boolean"
      ? syncOutcome.cacheInvalidated
      : Boolean(syncOutcome.result?.cacheInvalidation?.ok);
  const recoveryPending = Boolean(syncOutcome.recoveryPending);
  const staleReadRisk =
    typeof syncOutcome.staleReadRisk === "boolean"
      ? syncOutcome.staleReadRisk
      : !confirmed && readSource === "turso";

  return {
    neonCommitted: true,
    readSource,
    syncEnabled,
    triggered: syncOutcome.triggered,
    mode: syncOutcome.mode,
    synced,
    tursoSynced: confirmed,
    confirmed,
    cacheInvalidated,
    recoveryPending,
    staleReadRisk,
    ...(syncOutcome.reason ? { reason: syncOutcome.reason } : {}),
    ...(syncOutcome.result?.changedAnimeIds?.length
      ? { changedAnimeIds: syncOutcome.result.changedAnimeIds }
      : {}),
    ...(syncOutcome.result?.cacheInvalidation?.failedDomains?.length
      ? { failedDomains: syncOutcome.result.cacheInvalidation.failedDomains }
      : {}),
  };
}

export async function handlePostCatalogAnime(
  { request }: { request: Request },
  deps?: CatalogAnimeAdminDeps,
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

    const parsed = animeAdminPostSchema.safeParse(rawBody);
    if (!parsed.success) {
      const firstError = parsed.error.issues[0]?.message || "Dados inválidos.";
      return Response.json(
        { error: firstError, details: parsed.error.issues },
        { status: 400 },
      );
    }

    const data = parsed.data;

    try {
      sanitizeAdminCatalogImageUrl(data.cover);
      sanitizeAdminCatalogImageUrl(data.banner);
    } catch (imgErr) {
      return Response.json(
        { error: imgErr instanceof Error ? imgErr.message : "URL de imagem inválida." },
        { status: 400 },
      );
    }

    const result = await (deps?.executeUpsert ?? executeAdminUpsertCatalogAnime)(
      data,
      {
        ...(deps?.redisOverride !== undefined
          ? { redisOverride: deps.redisOverride }
          : {}),
        ...(deps?.withTransactionOverride
          ? { withTransactionOverride: deps.withTransactionOverride }
          : {}),
      },
    );

    const syncEnabled = isTursoCatalogSyncEnabled(deps?.envOverride);
    const triggerSync =
      deps?.triggerTursoSync ??
      (syncEnabled
        ? (await import("@/lib/turso-sync.server")).triggerReliableTursoCatalogSync
        : undefined);
    const syncOutcome = triggerSync
      ? await triggerSync({
          trigger: "admin_anime_post",
          request,
          animeIds: [result.animeId, data.id, ...(result.aliases ?? [])],
          syncOptions: deps?.envOverride
            ? { envOverride: deps.envOverride }
            : undefined,
        })
      : undefined;
    const tursoSync = buildAdminTursoSyncSummary(syncOutcome, deps?.envOverride);

    return Response.json({
      ok: true,
      neonCommitted: true,
      animeId: result.animeId,
      reusedOriginalId: result.reusedOriginalId,
      matchedBy: result.matchedBy,
      aliases: result.aliases,
      cover: result.cover,
      banner: result.banner,
      updatedAt: result.updatedAt,
      cacheInvalidation: result.cacheInvalidation,
      tursoSync,
      adminId,
    });
  } catch (err) {
    if (err instanceof CrossSiteRequestError) {
      return Response.json(
        { error: "Origem cruzada não permitida." },
        { status: err.status },
      );
    }
    if (err instanceof AdminGuardError) {
      return Response.json({ error: err.message }, { status: err.status });
    }

    console.error("[api/admin/catalog-anime] Erro ao salvar anime:", err);
    return Response.json(
      { error: "Erro interno ao atualizar metadados do anime.", details: String(err) },
      { status: 500 },
    );
  }
}

export async function handleDeleteCatalogAnime(
  { request }: { request: Request },
  deps?: CatalogAnimeAdminDeps,
): Promise<Response> {
  try {
    (deps?.assertSameSite ?? assertSameSiteRequest)();
    const adminId = await (deps?.requireAdmin ?? requireAdminUser)(request);

    let animeId = "";
    let seasonNumber: number | null = null;
    const url = new URL(request.url);
    const qId = url.searchParams.get("id");
    const qSeason = url.searchParams.get("seasonNumber");

    if (qId) {
      animeId = qId.trim();
      if (qSeason) {
        const parsed = parseInt(qSeason, 10);
        if (!isNaN(parsed) && parsed >= 1) seasonNumber = parsed;
      }
    } else {
      try {
        const body = await request.json();
        if (body?.id) animeId = String(body.id).trim();
        if (typeof body?.seasonNumber === "number" && body.seasonNumber >= 1) {
          seasonNumber = body.seasonNumber;
        }
      } catch {
        // Body vazio ou não JSON
      }
    }

    if (!animeId) {
      return Response.json(
        { error: "Identificador 'id' do anime é obrigatório." },
        { status: 400 },
      );
    }

    if (seasonNumber !== null) {
      const sql = await (deps?.getSqlOverride ?? getSql)();
      const lookup = await findCanonicalCatalogAnime(sql, { id: animeId });
      const resolvedAnimeId = lookup.canonicalId ?? animeId;

      const seasonResult = await (deps?.withTransactionOverride ?? withTransaction)(async (tx) => {
        const seasonEpRows = await tx.query<{
          id: string;
          seasonNumber: number | null;
          number: number;
        }>(
          `SELECT "id", "seasonNumber", "number"
           FROM "catalog_episode"
           WHERE "animeId" = $1 AND "seasonNumber" = $2;`,
          [resolvedAnimeId, seasonNumber],
        );

        if (seasonEpRows.length > 0) {
          const animeRows = await tx.query<{ episode_history: unknown }>(
            `SELECT "episode_history" FROM "catalog_anime" WHERE "id" = $1 LIMIT 1;`,
            [resolvedAnimeId],
          );
          const mergedSeasonHist = mergeEpisodeHistory(
            parseEpisodeHistoryArray(animeRows[0]?.episode_history),
            seasonEpRows.map((ep) => ({
              episodeId: ep.id,
              seasonNumber: Number(ep.seasonNumber ?? seasonNumber),
              number: Number(ep.number),
            })),
          );
          await tx.query(
            `UPDATE "catalog_anime"
             SET "episode_history" = $2::jsonb,
                 "updatedAt" = CURRENT_TIMESTAMP
             WHERE "id" = $1;`,
            [resolvedAnimeId, JSON.stringify(mergedSeasonHist)],
          );
        }

        const sRes = await tx.query<{ number: number }>(
          `DELETE FROM "catalog_season"
           WHERE "animeId" = $1 AND "number" = $2
           RETURNING "number";`,
          [resolvedAnimeId, seasonNumber],
        );

        const epRes = await tx.query<{ id: string; thumbnail: string | null }>(
          `DELETE FROM "catalog_episode"
           WHERE "animeId" = $1 AND "seasonNumber" = $2
           RETURNING "id", "thumbnail";`,
          [resolvedAnimeId, seasonNumber],
        );

        const deletedEpIds = epRes.map((e) => e.id);
        if (deletedEpIds.length > 0) {
          await tx.query(
            `DELETE FROM "episode_sources" WHERE "episode_id" = ANY($1);`,
            [deletedEpIds],
          );
        }

        return { sRes, epRes };
      });

      const deletedThumbUrls = seasonResult.epRes
        .map((e) => e.thumbnail)
        .filter((u): u is string => Boolean(u));
      if (deletedThumbUrls.length > 0) {
        try {
          const { deleteUnreferencedBlobsSafely } = await import(
            "@/lib/storage/blob-cleanup.server"
          );
          await deleteUnreferencedBlobsSafely(deletedThumbUrls, {
            sql,
            reason: "catalog_season_delete",
          });
        } catch {
          // fail-open
        }
      }

      const seasonAliases = new Set<string>([
        animeId,
        resolvedAnimeId,
        ...lookup.aliasIds,
      ]);
      if (lookup.row?.anilistId) seasonAliases.add(String(lookup.row.anilistId));
      if (lookup.row?.malId) seasonAliases.add(`mal-${lookup.row.malId}`);
      if (lookup.row?.kitsuId) seasonAliases.add(`kitsu-${lookup.row.kitsuId}`);

      const epRes = await invalidateCatalogEpisodesCacheScopedAsync({
        animeIds: Array.from(seasonAliases),
        sourceScope: "neon",
        redisOverride: deps?.redisOverride,
      });
      const homeEpRes =
        seasonResult.sRes.length > 0 || seasonResult.epRes.length > 0
          ? await invalidateHomePublicEpisodesCacheAsync({
              redisOverride: deps?.redisOverride,
              sourceScope: "neon",
            })
          : undefined;
      const recentRes =
        seasonResult.sRes.length > 0 || seasonResult.epRes.length > 0
          ? await invalidateHomeRecentlyAddedCacheAsync({
              redisOverride: deps?.redisOverride,
              sourceScope: "neon",
            })
          : undefined;
      const { invalidateSitemapCacheAsync } = await import("@/lib/seo");
      const {
        invalidateSelectiveCatalogCachesAsync,
        mergeCacheInvalidationReports,
      } = await import("@/lib/api");
      const sitemapRes = await invalidateSitemapCacheAsync(
        deps?.redisOverride,
        "neon",
      );
      const baseInvalidation = await invalidateSelectiveCatalogCachesAsync(
        "episodes",
        resolvedAnimeId,
        {
          anilistId: lookup.row?.anilistId,
          malId: lookup.row?.malId,
          kitsuId: lookup.row?.kitsuId,
          extraIds: Array.from(seasonAliases),
        },
        deps?.redisOverride,
        { sourceScope: "neon" },
      );
      const cacheInvalidation = mergeCacheInvalidationReports(baseInvalidation, [
        { domain: "catalog_episodes", result: epRes },
        { domain: "home_episodes", result: homeEpRes },
        { domain: "home_recently_added", result: recentRes },
        { domain: "sitemap", result: sitemapRes },
      ]);

      let seasonSyncOutcome: TriggerReliableTursoSyncResult | undefined;
      if (seasonResult.sRes.length > 0 || seasonResult.epRes.length > 0) {
        const triggerSync =
          deps?.triggerTursoSync ??
          (isTursoCatalogSyncEnabled(deps?.envOverride)
            ? (await import("@/lib/turso-sync.server")).triggerReliableTursoCatalogSync
            : undefined);
        if (triggerSync) {
          seasonSyncOutcome = await triggerSync({
            trigger: "admin_anime_season_delete",
            request,
            animeIds: Array.from(seasonAliases),
            deletedEpisodeIds: seasonResult.epRes.map((e) => e.id),
            deletedSeasonRefs:
              seasonResult.sRes.length > 0
                ? [{ animeId: resolvedAnimeId, seasonNumber }]
                : undefined,
            syncOptions: deps?.envOverride
              ? { envOverride: deps.envOverride }
              : undefined,
          });
        }
      }
      const tursoSync = buildAdminTursoSyncSummary(
        seasonSyncOutcome,
        deps?.envOverride,
      );

      return Response.json({
        ok: true,
        neonCommitted: true,
        animeId: resolvedAnimeId,
        seasonNumber,
        found: seasonResult.sRes.length > 0,
        deletedEpisodesCount: seasonResult.epRes.length,
        cacheInvalidation,
        tursoSync,
        adminId,
      });
    }

    // Exclusão lógica / arquivamento seguro do anime (sem perder referências de usuários nem histórico de episódios)
    const archiveResult = await (deps?.executeArchive ?? executeAdminArchiveCatalogAnime)(
      animeId,
      {
        ...(deps?.redisOverride !== undefined
          ? { redisOverride: deps.redisOverride }
          : {}),
        ...(deps?.withTransactionOverride
          ? { withTransactionOverride: deps.withTransactionOverride }
          : {}),
      },
    );

    let archiveSyncOutcome: TriggerReliableTursoSyncResult | undefined;
    if (archiveResult.found) {
      const triggerSync =
        deps?.triggerTursoSync ??
        (isTursoCatalogSyncEnabled(deps?.envOverride)
          ? (await import("@/lib/turso-sync.server")).triggerReliableTursoCatalogSync
          : undefined);
      if (triggerSync) {
        archiveSyncOutcome = await triggerSync({
          trigger: "admin_anime_archive",
          request,
          animeIds: [archiveResult.targetId, animeId],
          syncOptions: deps?.envOverride
            ? { envOverride: deps.envOverride }
            : undefined,
        });
      }
    }
    const tursoSync = buildAdminTursoSyncSummary(
      archiveSyncOutcome,
      deps?.envOverride,
    );

    return Response.json({
      ok: true,
      neonCommitted: true,
      deletedId: archiveResult.targetId,
      requestedId: animeId,
      found: archiveResult.found,
      archived: archiveResult.found,
      cacheInvalidation: archiveResult.cacheInvalidation,
      tursoSync,
      adminId,
    });
  } catch (err) {
    if (err instanceof CrossSiteRequestError) {
      return Response.json(
        { error: "Origem cruzada não permitida." },
        { status: err.status },
      );
    }
    if (err instanceof AdminGuardError) {
      return Response.json({ error: err.message }, { status: err.status });
    }

    console.error("[api/admin/catalog-anime] Erro ao excluir anime:", err);
    return Response.json(
      { error: "Erro interno ao excluir anime.", details: String(err) },
      { status: 500 },
    );
  }
}

export const Route = createFileRoute("/api/admin/catalog-anime")({
  server: {
    handlers: {
      POST: ({ request }) => handlePostCatalogAnime({ request }),
      DELETE: ({ request }) => handleDeleteCatalogAnime({ request }),
    },
  },
});

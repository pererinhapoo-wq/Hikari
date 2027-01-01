import { createFileRoute } from "@tanstack/react-router";
import { assertSameSiteRequest, CrossSiteRequestError } from "@/lib/auth/isolation.server";
import { requireAdminUser, AdminGuardError } from "@/lib/auth/admin-guard";
import {
  HikariAdminDatabaseConfigurationError,
  getHikariAdminSql,
  withHikariAdminTransaction,
} from "@/lib/hikari-admin-db.server";
import { withEpisodeTransaction } from "@/lib/episode-db";
import {
  EpisodeMetadataConflictError,
  upsertAnimeShowInRecentInEpisodeDb,
} from "@/lib/episode-persistence.server";
import { invalidateCatalogEpisodesCacheScopedAsync } from "@/lib/catalog-episodes.server";
import { invalidateHomePublicEpisodesCacheAsync } from "@/lib/home-episodes";
import { invalidateCatalogIndexAsync } from "@/lib/catalog-server-overlay.server";
import {
  invalidateHomeRecentlyAddedAllScopesAsync,
  invalidateHomeRecentlyAddedCacheAsync,
} from "@/lib/home-recently-added.server";
import {
  animeAdminPostSchema,
  CatalogAnimeIdentityConflictError,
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
  saveKitsuAnimeMetadata?: typeof import("@/lib/turso-catalog-admin.server").saveKitsuAnimeMetadataToTurso;
  redisOverride?: RedisEvalClient | null;
  withTransactionOverride?: typeof withHikariAdminTransaction;
  withEpisodeTransactionOverride?: typeof withEpisodeTransaction;
  getSqlOverride?: typeof getHikariAdminSql;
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

    // A opção de Recém-Adicionados é independente da origem do anime e deve
    // ser persistida no Episode Storage inclusive no fluxo de importação Kitsu.

    // Importação explícita do Kitsu é persistida diretamente no hikari-catalog.
    // Não consultar nem gravar no PostgreSQL Admin neste caminho: ele continua
    // reservado aos registros administrativos legados e às demais operações do Admin.
    const isKitsuCatalogImport =
      data.kitsuCatalogImport === true ||
      (data.id.startsWith("kitsu-") && Number.isSafeInteger(data.kitsuId) && Number(data.kitsuId) > 0);
    if (isKitsuCatalogImport) {
      try {
        const saveKitsuAnimeMetadata =
          deps?.saveKitsuAnimeMetadata ??
          (await import("@/lib/turso-catalog-admin.server")).saveKitsuAnimeMetadataToTurso;
        const result = await saveKitsuAnimeMetadata(data);
        let episodeDbConfirmed = false;
        if (hasShowInRecentWrite) {
          try {
            await (deps?.withEpisodeTransactionOverride ?? withEpisodeTransaction)(
              async (epTx) =>
                upsertAnimeShowInRecentInEpisodeDb(
                  epTx,
                  result.animeId,
                  data.showInRecent as boolean,
                  data.title || data.titleRomaji || data.titleEnglish || result.animeId,
                ),
            );
            episodeDbConfirmed = true;
          } catch (episodeError) {
            console.error(
              "[api/admin/catalog-anime] Anime Kitsu salvo no Turso, mas showInRecent falhou no Episode Storage:",
              episodeError,
            );
            return Response.json(
              {
                error: "O anime foi salvo no hikari-catalog, mas não foi possível confirmar Recém-Adicionados no Episode Storage.",
                code: "EPISODE_DB_RECENT_WRITE_FAILED",
                tursoCommitted: true,
                episodeDbConfirmed: false,
                animeId: result.animeId,
              },
              { status: 503 },
            );
          }
        }
        // A gravação já foi confirmada no hikari-catalog. Falha de cache não
        // pode transformar um commit concluído em HTTP 500 e induzir reenvio.
        let cacheInvalidation;
        try {
          cacheInvalidation = await invalidateCatalogIndexAsync(
            deps?.redisOverride,
            "turso",
          );
        } catch (cacheError) {
          console.warn(
            "[api/admin/catalog-anime] Anime Kitsu salvo; invalidação de cache pendente:",
            cacheError instanceof Error ? cacheError.message : cacheError,
          );
          cacheInvalidation = { ok: false, pending: true };
        }
        let recentCacheInvalidation;
        if (episodeDbConfirmed) {
          recentCacheInvalidation = await invalidateHomeRecentlyAddedAllScopesAsync(
            deps?.redisOverride,
          );
        }
        return Response.json({
          ok: true,
          neonCommitted: false,
          tursoCommitted: true,
          ...(episodeDbConfirmed
            ? { episodeDbConfirmed: true, showInRecent: data.showInRecent }
            : {}),
          ...(recentCacheInvalidation
            ? { recentCacheInvalidation }
            : {}),
          animeId: result.animeId,
          reusedOriginalId: result.reusedOriginalId,
          matchedBy: result.reusedOriginalId ? "external_id" : "kitsu_id",
          aliases: [result.animeId],
          cover: result.cover,
          banner: result.banner,
          updatedAt: result.updatedAt,
          cacheInvalidation,
          adminId,
        });
      } catch (tursoError) {
        console.error(
          "[api/admin/catalog-anime] Falha ao gravar novo anime Kitsu no hikari-catalog:",
          tursoError,
        );
        return Response.json(
          {
            error: tursoError instanceof Error
              ? tursoError.message
              : "Não foi possível gravar o anime no hikari-catalog.",
            code: "TURSO_CATALOG_WRITE_FAILED",
            neonCommitted: false,
            tursoCommitted: false,
          },
          { status: 503 },
        );
      }
    }

    // Quando showInRecent é explicitamente alterado pelo admin, o novo Neon
    // (HIKARI_EPISODE_DATABASE_URL) é a fonte de verdade exclusiva.
    // Nunca grava quando omitido ou quando enviado sem `showInRecentExplicitlyEdited: true`.
    if (
      data.showInRecentExplicitlyEdited === true &&
      typeof data.showInRecent !== "boolean"
    ) {
      return Response.json(
        {
          error:
            "showInRecent deve ser estritamente boolean quando showInRecentExplicitlyEdited=true.",
          code: "INVALID_SHOW_IN_RECENT",
        },
        { status: 400 },
      );
    }
    const hasShowInRecentWrite =
      data.showInRecentExplicitlyEdited === true &&
      typeof data.showInRecent === "boolean";
    let authoritativeShowInRecent: { animeId: string; showInRecent: boolean } | null = null;
    if (hasShowInRecentWrite) {
      authoritativeShowInRecent = await (
        deps?.withEpisodeTransactionOverride ?? withEpisodeTransaction
      )(async (epTx) =>
        upsertAnimeShowInRecentInEpisodeDb(
          epTx,
          data.id,
          data.showInRecent as boolean,
          data.title || data.titleRomaji || data.titleEnglish || data.id,
        ),
      );
    }

    const corePayload = hasShowInRecentWrite
      ? data
      : {
          ...data,
          showInRecent: undefined,
          showInRecentExplicitlyEdited: false,
        };

    const invalidateShowInRecentCaches = async () => {
      const [recentInv, neonIdxInv, tursoIdxInv] = await Promise.all([
        invalidateHomeRecentlyAddedAllScopesAsync(deps?.redisOverride),
        invalidateCatalogIndexAsync(deps?.redisOverride, "neon"),
        invalidateCatalogIndexAsync(deps?.redisOverride, "turso"),
      ]);
      return {
        homeRecentlyAdded: recentInv,
        catalogIndexNeon: neonIdxInv,
        catalogIndexTurso: tursoIdxInv,
        ok: recentInv.ok && neonIdxInv.ok && tursoIdxInv.ok,
      };
    };

    let result;
    try {
      result = await (deps?.executeUpsert ?? executeAdminUpsertCatalogAnime)(
        corePayload,
        {
          ...(deps?.redisOverride !== undefined
            ? { redisOverride: deps.redisOverride }
            : {}),
          ...(deps?.withTransactionOverride
            ? { withTransactionOverride: deps.withTransactionOverride }
            : {}),
        },
      );
    } catch (coreErr) {
      if (hasShowInRecentWrite && authoritativeShowInRecent) {
        const cacheInvalidationAfterEpisodeCommit =
          await invalidateShowInRecentCaches();
        const hasOtherCatalogEdits = Boolean(
          data.coverExplicitlyEdited ||
            data.bannerExplicitlyEdited ||
            data.badgesExplicitlyEdited ||
            (Array.isArray(data.seasons) && data.seasons.length > 0),
        );
        if (!hasOtherCatalogEdits) {
          console.warn(
            "[api/admin/catalog-anime] CORE indisponível após gravar showInRecent no novo Neon:",
            coreErr instanceof Error ? coreErr.message : String(coreErr),
          );
          return Response.json({
            ok: true,
            episodeDbConfirmed: true,
            coreConfirmed: false,
            coreUnavailable: true,
            neonCommitted: false,
            animeId: authoritativeShowInRecent.animeId,
            showInRecent: authoritativeShowInRecent.showInRecent,
            cacheInvalidation: cacheInvalidationAfterEpisodeCommit,
            adminId,
          });
        }
        return Response.json(
          {
            ok: false,
            episodeDbConfirmed: true,
            coreConfirmed: false,
            showInRecent: authoritativeShowInRecent.showInRecent,
            cacheInvalidation: cacheInvalidationAfterEpisodeCommit,
            error:
              "showInRecent foi gravado no novo Neon, mas o catálogo principal está indisponível para concluir as demais alterações.",
            code: "CORE_UNAVAILABLE_AFTER_EPISODE_DB_COMMIT",
          },
          { status: 503 },
        );
      }
      throw coreErr;
    }

    if (hasShowInRecentWrite) {
      await invalidateShowInRecentCaches();
    }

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
      coreConfirmed: true,
      ...(authoritativeShowInRecent
        ? {
            episodeDbConfirmed: true,
            showInRecent: authoritativeShowInRecent.showInRecent,
          }
        : {}),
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
    if (err instanceof HikariAdminDatabaseConfigurationError) {
      return Response.json(
        { error: err.message, code: "EPISODE_DB_UNCONFIGURED" },
        { status: 503 },
      );
    }
    if (err instanceof EpisodeMetadataConflictError) {
      return Response.json(
        { error: err.message, code: err.code, details: err.details },
        { status: err.status },
      );
    }
    if (err instanceof CatalogAnimeIdentityConflictError) {
      return Response.json(
        {
          error: err.message,
          code: err.code,
          details: err.details,
          conflictingCandidateIds: err.details.conflictingCandidateIds,
        },
        { status: err.status },
      );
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
      const sql = await (deps?.getSqlOverride ?? getHikariAdminSql)();
      const lookup = await findCanonicalCatalogAnime(
        sql,
        { id: animeId },
        { includeUserSnapshotFallback: false },
      );
      const resolvedAnimeId = lookup.canonicalId ?? animeId;

      const seasonResult = await (deps?.withTransactionOverride ?? withHikariAdminTransaction)(async (tx) => {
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
            adminSql: sql,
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

    if (!archiveResult.found) {
      // Animes Kitsu recém-cadastrados vivem somente no hikari-catalog.
      // Não reportar sucesso falso quando o registro não existe no PostgreSQL Admin.
      if (animeId.startsWith("kitsu-") || animeId.startsWith("local-")) {
        const { archiveTursoKitsuAnime } = await import("@/lib/turso-catalog-admin.server");
        const tursoArchive = await archiveTursoKitsuAnime(animeId);
        if (tursoArchive.found) {
          const [catalogIndex, homeRecent] = await Promise.all([
            invalidateCatalogIndexAsync(deps?.redisOverride, "turso"),
            invalidateHomeRecentlyAddedCacheAsync({
              redisOverride: deps?.redisOverride,
              sourceScope: "turso",
            }),
          ]);
          const { invalidateSitemapCacheAsync } = await import("@/lib/seo");
          const sitemap = await invalidateSitemapCacheAsync(deps?.redisOverride, "turso");
          return Response.json({
            ok: true,
            neonCommitted: false,
            tursoCommitted: true,
            deletedId: tursoArchive.animeId,
            requestedId: animeId,
            found: true,
            archived: true,
            cacheInvalidation: {
              catalogIndex,
              homeRecentlyAdded: homeRecent,
              sitemap,
              ok: catalogIndex.ok && homeRecent.ok && sitemap.ok,
            },
            adminId,
          });
        }
      }

      return Response.json(
        {
          error: "Anime não encontrado no PostgreSQL Admin nem no hikari-catalog.",
          code: "ADMIN_CATALOG_ANIME_NOT_FOUND",
          found: false,
        },
        { status: 404 },
      );
    }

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

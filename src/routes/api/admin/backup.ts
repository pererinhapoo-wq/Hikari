import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { assertSameSiteRequest, CrossSiteRequestError } from "@/lib/auth/isolation.server";
import { requireAdminUser, AdminGuardError } from "@/lib/auth/admin-guard";
import { getSql, withTransaction } from "@/lib/db";
import {
  loadAllSettingsFromDb,
  saveSettingsWithInvalidation,
  invalidatePublicSettingsCacheAsync,
} from "@/lib/settings/settings.server";
import { invalidateCatalogEpisodesCacheAsync } from "@/lib/catalog-episodes.server";
import { invalidateHomePublicEpisodesCacheAsync } from "@/lib/home-episodes";
import { invalidateHomeRecentlyAddedCacheAsync } from "@/lib/home-recently-added.server";
import {
  invalidateServerCatalogCachesAsync,
  mergeCacheInvalidationReports,
} from "@/lib/api";
import { sanitizePlayableVideoUrl } from "@/lib/published-episodes";
import { syncCatalogEpisodeSlotsToSources } from "@/lib/sources";
import { validateHikariPlayerEpisodeId } from "@/lib/hikari-player";
import { parseAnitube22PlayerUrl } from "@/lib/anitube22";
import { SOURCE_SYNC_CONCURRENCY, runWithConcurrency } from "@/lib/concurrency";
import { resolveEpisodeAudioPatch, resolveEpisodeBadgesPatch } from "@/lib/episode-writer";
import { normalizeEpisodeAudio, type EpisodeAudio } from "@/lib/types";
import {
  discoverMatchingOrphanIdsFromUserTables,
  findMatchingTombstoneAliases,
  getAllAliasIdsForCanonical,
  inferIsDubbedFromTitles,
  normalizeIdentityTitle,
  parseEpisodeHistoryArray,
  parsePositiveIntId,
  mergeEpisodeHistory,
  reconcileAnimeIdentityReferences,
  reconcileEpisodeIdentityReferences,
  resolveReregistrationTargetId,
  rowIsDubbed,
  upsertAliasMapping,
  type CatalogAnimeIdentityRow,
  type EpisodeHistoryEntry,
} from "@/lib/anime-identity";

const episodeSchema = z.object({
  id: z.string().trim().min(1).max(128),
  number: z.number().int().min(0),
  title: z.string().max(255).optional().nullable(),
  thumbnail: z.string().max(2048).optional().nullable(),
  duration: z.string().max(64).optional().nullable(),
  synopsis: z.string().max(10000).optional().nullable(),
  videoUrl: z.string().max(2048).optional().nullable(),
  videoUrl2: z.string().max(2048).optional().nullable(),
  videoUrl3: z.string().max(2048).optional().nullable(),
  videoUrl4: z.string().max(2048).optional().nullable(),
  videoUrl5: z.string().max(2048).optional().nullable(),
  hikariPlayerEpisodeId: z.string().max(255).optional().nullable(),
  audio: z
    .preprocess((val) => {
      if (val === undefined) return undefined;
      if (val === null) return null;
      if (typeof val === "string" && val.trim() === "") return null;
      return normalizeEpisodeAudio(val) ?? val;
    }, z.enum(["sub", "dub"]).nullable())
    .optional(),
  recentBadges: z
    .object({
      lancamento: z.boolean().optional(),
      novo: z.boolean().optional(),
      final: z.boolean().optional(),
    })
    .optional()
    .nullable(),
  published: z.boolean().optional(),
});

const seasonSchema = z.object({
  id: z.string().optional().nullable(),
  number: z.number().int().min(1),
  title: z.string().max(255).optional().nullable(),
  position: z.number().int().min(0).optional().nullable(),
  episodes: z.array(episodeSchema).default([]),
});

const animeSchema = z.object({
  id: z.string().trim().min(1).max(128),
  titleRomaji: z.string().max(255).optional().nullable(),
  titleEnglish: z.string().max(255).optional().nullable(),
  titleNative: z.string().max(255).optional().nullable(),
  cover: z.string().max(2048).optional().nullable(),
  banner: z.string().max(2048).optional().nullable(),
  synopsis: z.string().max(15000).optional().nullable(),
  score: z.number().min(0).max(100).optional().nullable(),
  genres: z.array(z.string().max(64)).default([]),
  format: z.string().max(32).optional().nullable(),
  status: z.string().max(32).optional().nullable(),
  episodesCount: z.number().int().optional().nullable(),
  season: z.string().max(32).optional().nullable(),
  year: z.number().int().optional().nullable(),
  trailerId: z.string().max(255).optional().nullable(),
  anilistId: z.number().int().optional().nullable(),
  malId: z.number().int().optional().nullable(),
  kitsuId: z.number().int().optional().nullable(),
  duplicateOfId: z.string().max(128).optional().nullable(),
  hidden: z.boolean().optional().nullable(),
  seasons: z.array(seasonSchema).default([]),
});

const backupPackageSchema = z.object({
  version: z.string().optional(),
  exportedAt: z.string().optional(),
  catalog: z.array(animeSchema).optional(),
  animes: z.array(animeSchema).optional(),
  settings: z.record(z.string(), z.unknown()).optional(),
});

export async function handleGetBackup({ request }: { request: Request }): Promise<Response> {
  try {
    assertSameSiteRequest();
    const adminId = await requireAdminUser(request);

          const url = new URL(request.url);
          const type = (url.searchParams.get("type") || "full").trim().toLowerCase();
          const sql = await getSql();

          const now = new Date().toISOString().split("T")[0];

          // 1. Exportação de Configurações
          if (type === "settings") {
            const settings = await loadAllSettingsFromDb();
            const payload = {
              version: "2.0",
              type: "settings",
              exportedAt: new Date().toISOString(),
              adminId,
              settings,
            };

            return new Response(JSON.stringify(payload, null, 2), {
              headers: {
                "Content-Type": "application/json; charset=utf-8",
                "Content-Disposition": `attachment; filename="hikari-settings-backup-${now}.json"`,
              },
            });
          }

          // 2. Consulta do Catálogo Completo (Animes + Temporadas + Episódios)
          const animes = await sql.query<{
            id: string;
            title: string;
            titleEnglish: string | null;
            titleNative: string | null;
            cover: string | null;
            banner: string | null;
            synopsis: string | null;
            score: number | null;
            genres: string[] | null;
            format: string | null;
            status: string | null;
            episodesCount: number | null;
            season: string | null;
            year: number | null;
            trailerId: string | null;
            hidden: boolean | null;
          }>(`
            SELECT
              "id", "title", "titleEnglish", "titleNative",
              "cover", "banner", "synopsis", "score",
              "genres", "format", "status", "episodesCount",
              "season", "year", "trailerId", "hidden"
            FROM "catalog_anime"
            WHERE "archived_at" IS NULL
            ORDER BY "title" ASC;
          `);

          const seasons = await sql.query<{
            animeId: string;
            number: number;
            title: string | null;
            position: number;
          }>(`
            SELECT s."animeId", s."number", s."title", s."position"
            FROM "catalog_season" s
            INNER JOIN "catalog_anime" a ON a."id" = s."animeId"
            WHERE a."archived_at" IS NULL
            ORDER BY s."animeId" ASC, s."number" ASC;
          `);

          const episodes = await sql.query<{
            id: string;
            animeId: string;
            seasonNumber: number;
            number: number;
            title: string | null;
            thumbnail: string | null;
            duration: string | null;
            synopsis: string | null;
            videoUrl: string | null;
            videoUrl2: string | null;
            videoUrl3: string | null;
            videoUrl4: string | null;
            videoUrl5: string | null;
            hikariPlayerEpisodeId: string | null;
            audio: string | null;
            badgeLancamento: boolean;
            badgeNovo: boolean;
            badgeFinal: boolean;
            published: boolean | null;
          }>(`
            SELECT
              e."id", e."animeId", e."seasonNumber", e."number",
              e."title", e."thumbnail", e."duration", e."synopsis",
              e."videoUrl", e."videoUrl2", e."videoUrl3", e."videoUrl4", e."videoUrl5",
              e."hikari_player_episode_id" AS "hikariPlayerEpisodeId",
              e."audio",
              COALESCE(e."badge_lancamento", false) AS "badgeLancamento",
              COALESCE(e."badge_novo", false) AS "badgeNovo",
              COALESCE(e."badge_final", false) AS "badgeFinal",
              e."published"
            FROM "catalog_episode" e
            INNER JOIN "catalog_anime" a ON a."id" = e."animeId"
            WHERE a."archived_at" IS NULL
            ORDER BY e."animeId" ASC, e."seasonNumber" ASC, e."number" ASC;
          `);

          // Agrupamento hierárquico
          const episodesBySeason = new Map<string, typeof episodes>();
          for (const ep of episodes) {
            const key = `${ep.animeId}_${ep.seasonNumber}`;
            const list = episodesBySeason.get(key) || [];
            list.push(ep);
            episodesBySeason.set(key, list);
          }

          const seasonsByAnime = new Map<string, any[]>();
          for (const s of seasons) {
            const epList = episodesBySeason.get(`${s.animeId}_${s.number}`) || [];
            const list = seasonsByAnime.get(s.animeId) || [];
            list.push({
              number: s.number,
              title: s.title,
              position: s.position,
              episodes: epList.map((e) => ({
                id: e.id,
                number: e.number,
                title: e.title,
                thumbnail: e.thumbnail,
                duration: e.duration,
                synopsis: e.synopsis,
                videoUrl: sanitizePlayableVideoUrl(e.videoUrl),
                videoUrl2: sanitizePlayableVideoUrl(e.videoUrl2),
                videoUrl3: sanitizePlayableVideoUrl(e.videoUrl3),
                videoUrl4: sanitizePlayableVideoUrl(e.videoUrl4),
                videoUrl5: sanitizePlayableVideoUrl(e.videoUrl5),
                hikariPlayerEpisodeId: e.hikariPlayerEpisodeId ?? null,
                audio: normalizeEpisodeAudio(e.audio),
                recentBadges: {
                  lancamento: Boolean(e.badgeLancamento),
                  novo: Boolean(e.badgeNovo),
                  final: Boolean(e.badgeFinal),
                },
                published: Boolean(e.published),
              })),
            });
            seasonsByAnime.set(s.animeId, list);
          }

          const catalogTree = animes.map((a) => {
            const aSeasons = seasonsByAnime.get(a.id) || [];
            return {
              id: a.id,
              titleRomaji: a.title,
              titleEnglish: a.titleEnglish,
              titleNative: a.titleNative,
              cover: a.cover,
              banner: a.banner,
              synopsis: a.synopsis,
              score: a.score,
              genres: a.genres || [],
              format: a.format,
              status: a.status,
              episodesCount: a.episodesCount,
              season: a.season,
              year: a.year,
              trailerId: a.trailerId,
              hidden: Boolean(a.hidden),
              seasons: aSeasons,
            };
          });

          if (type === "catalog") {
            const payload = {
              version: "2.0",
              type: "catalog",
              exportedAt: new Date().toISOString(),
              adminId,
              counts: {
                animes: catalogTree.length,
                seasons: seasons.length,
                episodes: episodes.length,
              },
              animes: catalogTree,
            };

            return new Response(JSON.stringify(payload, null, 2), {
              headers: {
                "Content-Type": "application/json; charset=utf-8",
                "Content-Disposition": `attachment; filename="hikari-catalog-backup-${now}.json"`,
              },
            });
          }

          // 3. Exportação Unificada Completa (Catálogo + Configurações)
          const allSettings = await loadAllSettingsFromDb();

          const fullPayload = {
            version: "2.0",
            type: "full_backup",
            exportedAt: new Date().toISOString(),
            adminId,
            counts: {
              animes: catalogTree.length,
              seasons: seasons.length,
              episodes: episodes.length,
              settingsKeys: Object.keys(allSettings).length,
            },
            catalog: catalogTree,
            settings: allSettings,
          };

          return new Response(JSON.stringify(fullPayload, null, 2), {
            headers: {
              "Content-Type": "application/json; charset=utf-8",
              "Content-Disposition": `attachment; filename="hikari-full-backup-${now}.json"`,
            },
          });
        } catch (err) {
          if (err instanceof CrossSiteRequestError) {
            return Response.json({ error: "Origem cruzada não permitida." }, { status: err.status });
          }
          if (err instanceof AdminGuardError) {
            return Response.json({ error: err.message }, { status: err.status });
          }
          console.error("[api/admin/backup] Erro na exportação:", err);
          return Response.json({ error: "Erro interno durante a exportação." }, { status: 500 });
        }
}

export async function handlePostBackup(
  { request }: { request: Request },
  deps?: { assertSameSite?: () => void },
): Promise<Response> {
  try {
    (deps?.assertSameSite ?? assertSameSiteRequest)();
    const adminId = await requireAdminUser(request);

          let rawBody: unknown;
          try {
            rawBody = await request.json();
          } catch {
            return Response.json({ error: "JSON inválido." }, { status: 400 });
          }

          const bodyObj = rawBody as Record<string, unknown>;
          const action = bodyObj?.action;

          // 1. Validação Prévia / Dry-Run Detalhada
          if (action === "preview") {
            const rawContent = bodyObj?.content;
            if (!rawContent || typeof rawContent !== "object") {
              return Response.json(
                { error: "Nenhum conteúdo JSON válido recebido para validação." },
                { status: 400 },
              );
            }

            const parsed = backupPackageSchema.safeParse(rawContent);
            if (!parsed.success) {
              return Response.json(
                {
                  valid: false,
                  error: parsed.error.issues[0]?.message || "Estrutura do arquivo inválida.",
                  details: parsed.error.issues,
                },
                { status: 400 },
              );
            }

            const data = parsed.data;
            const animesList = data.catalog || data.animes || [];
            const sql = await getSql();

            let totalSeasons = 0;
            let totalEpisodes = 0;
            const newAnimes: Array<{ id: string; title: string }> = [];
            const existingAnimes: Array<{ id: string; title: string }> = [];
            const statusChanges: Array<{ id: string; title: string; oldStatus: string | null; newStatus: string | null }> = [];
            const ambiguousRecords: Array<{ id: string; title: string; reason: string }> = [];

            for (const a of animesList) {
              totalSeasons += a.seasons?.length || 0;
              for (const s of a.seasons || []) {
                totalEpisodes += s.episodes?.length || 0;
              }

              const animeTitle =
                a.titleRomaji?.trim() ||
                a.titleEnglish?.trim() ||
                a.titleNative?.trim() ||
                a.id;

              const inferredAnilistId =
                parsePositiveIntId(a.anilistId) ?? parsePositiveIntId(a.id);
              const inferredMalId =
                parsePositiveIntId(a.malId) ??
                (a.id.startsWith("mal-") ? parsePositiveIntId(a.id.slice(4)) : null);
              const inferredKitsuId =
                parsePositiveIntId(a.kitsuId) ??
                (a.id.startsWith("kitsu-") ? parsePositiveIntId(a.id.slice(6)) : null);
              const isDubbed = Boolean(
                inferIsDubbedFromTitles({
                  id: a.id,
                  title: animeTitle,
                  titleRomaji: a.titleRomaji,
                  titleEnglish: a.titleEnglish,
                  titleNative: a.titleNative,
                  duplicateOfId: a.duplicateOfId,
                }),
              );

              const reregResolution = await resolveReregistrationTargetId(sql, {
                requestedId: a.id,
                id: a.id,
                anilistId: inferredAnilistId,
                malId: inferredMalId,
                kitsuId: inferredKitsuId,
                title: animeTitle,
                titleRomaji: a.titleRomaji,
                titleEnglish: a.titleEnglish,
                titleNative: a.titleNative,
                format: a.format,
                year: a.year,
                isDubbed,
                duplicateOfId: a.duplicateOfId,
              });

              if (reregResolution.ambiguous) {
                ambiguousRecords.push({
                  id: a.id,
                  title: animeTitle,
                  reason: "Correspondência ambígua detectada no catálogo. Registro ignorado.",
                });
                continue;
              }

              const targetId = reregResolution.targetId;
              const existingRows = await sql<{ id: string; status: string | null; archived_at: string | null }>`
                SELECT "id", "status", "archived_at"
                FROM "catalog_anime"
                WHERE "id" = ${targetId} OR "id" = ${a.id}
                LIMIT 1
              `;

              const existing = existingRows[0];
              if (existing && !existing.archived_at) {
                existingAnimes.push({ id: a.id, title: animeTitle });
                const currentStatus = existing.status?.trim() || null;
                const newStatus = a.status?.trim() || null;
                if (newStatus && currentStatus !== newStatus) {
                  statusChanges.push({
                    id: a.id,
                    title: animeTitle,
                    oldStatus: currentStatus,
                    newStatus,
                  });
                }
              } else {
                newAnimes.push({ id: a.id, title: animeTitle });
              }
            }

            const settingsCount = data.settings ? Object.keys(data.settings).length : 0;

            return Response.json({
              valid: true,
              counts: {
                animes: animesList.length,
                seasons: totalSeasons,
                episodes: totalEpisodes,
                settings: settingsCount,
                newAnimesCount: newAnimes.length,
                existingAnimesCount: existingAnimes.length,
                statusChangesCount: statusChanges.length,
                ambiguousCount: ambiguousRecords.length,
              },
              details: {
                newAnimes,
                existingAnimes,
                statusChanges,
                ambiguousRecords,
              },
              version: data.version || "1.0",
              exportedAt: data.exportedAt || null,
            });
          }

          // 2. Execução da Importação com Confirmação Obrigatória
          if (action === "import") {
            const confirmed = bodyObj?.confirmed === true;
            if (!confirmed) {
              return Response.json(
                { error: "A confirmação explícita é obrigatória para executar a importação." },
                { status: 400 },
              );
            }

            const rawContent = bodyObj?.content;
            const parsed = backupPackageSchema.safeParse(rawContent);
            if (!parsed.success) {
              return Response.json(
                { error: "Dados inválidos para importação." },
                { status: 400 },
              );
            }

            const data = parsed.data;
            const animesList = data.catalog || data.animes || [];
            const settingsMap = data.settings;

            let importedAnimes = 0;
            let importedSeasons = 0;
            let importedEpisodes = 0;
            let importedSettings = 0;
            const importedEpisodeSources: Array<{
              episodeId: string;
              episodeAudio: EpisodeAudio | null;
              slots: Array<{ url: string | null; priority: number }>;
            }> = [];
            const affectedAnimeIds = new Set<string>();

            // Transação dedicada e segura para o catálogo
            if (animesList.length > 0) {
              await withTransaction(async (tx) => {
                for (const anime of animesList) {
                  const animeTitle =
                    anime.titleRomaji?.trim() ||
                    anime.titleEnglish?.trim() ||
                    anime.titleNative?.trim() ||
                    anime.id;

                  const inferredAnilistId =
                    parsePositiveIntId(anime.anilistId) ?? parsePositiveIntId(anime.id);
                  const inferredMalId =
                    parsePositiveIntId(anime.malId) ??
                    (anime.id.startsWith("mal-")
                      ? parsePositiveIntId(anime.id.slice(4))
                      : null);
                  const inferredKitsuId =
                    parsePositiveIntId(anime.kitsuId) ??
                    (anime.id.startsWith("kitsu-")
                      ? parsePositiveIntId(anime.id.slice(6))
                      : null);

                  const isDubbed = Boolean(
                    inferIsDubbedFromTitles({
                      id: anime.id,
                      title: animeTitle,
                      titleRomaji: anime.titleRomaji,
                      titleEnglish: anime.titleEnglish,
                      titleNative: anime.titleNative,
                      duplicateOfId: anime.duplicateOfId,
                    }),
                  );

                  const reregResolution = await resolveReregistrationTargetId(tx, {
                    requestedId: anime.id,
                    id: anime.id,
                    anilistId: inferredAnilistId,
                    malId: inferredMalId,
                    kitsuId: inferredKitsuId,
                    title: animeTitle,
                    titleRomaji: anime.titleRomaji,
                    titleEnglish: anime.titleEnglish,
                    titleNative: anime.titleNative,
                    format: anime.format,
                    year: anime.year,
                    isDubbed,
                    duplicateOfId: anime.duplicateOfId,
                  });

                  if (reregResolution.ambiguous) {
                    // Correspondência ambígua: ignorar automaticamente e não alterar nenhum registro nem duplicar
                    continue;
                  }

                  const targetAnimeId = reregResolution.targetId || anime.id;

                  // Verificar se o anime já existe ativamente no banco
                  const activeCheck = await tx.query<{ id: string; status: string | null }>(
                    `SELECT "id", "status" FROM "catalog_anime" WHERE "id" = $1 AND "archived_at" IS NULL LIMIT 1;`,
                    [targetAnimeId],
                  );

                  if (activeCheck.length > 0) {
                    // ANIME JÁ EXISTENTE: Preservar dados manuais, capas, banners, sinopses, títulos, episódios e temporadas.
                    // Atualizar SOMENTE status (quando alterado/autorizado) e IDs externos se ausentes.
                    const existingRow = activeCheck[0];
                    const newStatus = anime.status?.trim() || null;

                    if (newStatus && existingRow.status !== newStatus) {
                      await tx.query(
                        `UPDATE "catalog_anime"
                         SET "status" = $1,
                             "anilistId" = COALESCE("anilistId", $2),
                             "malId" = COALESCE("malId", $3),
                             "kitsuId" = COALESCE("kitsuId", $4),
                             "updatedAt" = CURRENT_TIMESTAMP
                         WHERE "id" = $5;`,
                        [newStatus, inferredAnilistId, inferredMalId, inferredKitsuId, targetAnimeId],
                      );
                    } else {
                      await tx.query(
                        `UPDATE "catalog_anime"
                         SET "anilistId" = COALESCE("anilistId", $1),
                             "malId" = COALESCE("malId", $2),
                             "kitsuId" = COALESCE("kitsuId", $3),
                             "updatedAt" = CURRENT_TIMESTAMP
                         WHERE "id" = $4;`,
                        [inferredAnilistId, inferredMalId, inferredKitsuId, targetAnimeId],
                      );
                    }

                    affectedAnimeIds.add(targetAnimeId);
                    importedAnimes++;
                    continue;
                  }

                  // ANIME NOVO: Cadastrar normalmente
                  const cleanCover =
                    anime.cover?.trim() && !anime.cover.startsWith("blob:")
                      ? anime.cover.trim()
                      : null;
                  const cleanBanner =
                    anime.banner?.trim() && !anime.banner.startsWith("blob:")
                      ? anime.banner.trim()
                      : null;
                  const cleanDuplicateOfId =
                    typeof anime.duplicateOfId === "string" &&
                    anime.duplicateOfId.trim()
                      ? anime.duplicateOfId.trim()
                      : null;

                  const normTitle = normalizeIdentityTitle(animeTitle);
                  const hiddenProvided =
                    anime.hidden !== undefined && anime.hidden !== null;

                  await tx.query(
                    `INSERT INTO "catalog_anime" (
                       "id", "title", "anilistId", "malId", "kitsuId",
                       "titleRomaji", "titleEnglish", "titleNative",
                       "cover", "banner", "synopsis",
                       "format", "status", "episodesCount", "season",
                       "year", "genres", "trailerId",
                       "hidden", "score", "title_norm", "archived_at", "episode_history",
                       "duplicate_of_id",
                       "createdAt", "updatedAt"
                     )
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, NULL, $21::jsonb, $22, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);`,
                    [
                      targetAnimeId,
                      animeTitle,
                      inferredAnilistId,
                      inferredMalId,
                      inferredKitsuId,
                      anime.titleRomaji?.trim() || null,
                      anime.titleEnglish?.trim() || null,
                      anime.titleNative?.trim() || null,
                      cleanCover,
                      cleanBanner,
                      anime.synopsis?.trim() || null,
                      anime.format?.trim() || "TV",
                      anime.status?.trim() || "FINISHED",
                      anime.episodesCount ?? null,
                      anime.season?.trim() || null,
                      anime.year ?? null,
                      anime.genres || [],
                      anime.trailerId?.trim() || null,
                      anime.hidden ?? false,
                      anime.score ?? null,
                      normTitle || null,
                      JSON.stringify(reregResolution.mergedEpisodeHistory),
                      cleanDuplicateOfId,
                    ],
                  );

                  affectedAnimeIds.add(targetAnimeId);
                  importedAnimes++;

                  for (const season of anime.seasons || []) {
                    const sTitle = season.title?.trim() || `Temporada ${season.number}`;
                    const sPos = season.position ?? (season.number - 1);

                    await tx.query(
                      `INSERT INTO "catalog_season" ("animeId", "number", "title", "position", "createdAt")
                       VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP)
                       ON CONFLICT ("animeId", "number") DO NOTHING;`,
                      [targetAnimeId, season.number, sTitle, sPos],
                    );
                    importedSeasons++;

                    for (const ep of season.episodes || []) {
                      const v1 = sanitizePlayableVideoUrl(ep.videoUrl);
                      const v2 = sanitizePlayableVideoUrl(ep.videoUrl2);
                      const v3 = sanitizePlayableVideoUrl(ep.videoUrl3);
                      const v4 = sanitizePlayableVideoUrl(ep.videoUrl4);
                      const v5 = sanitizePlayableVideoUrl(ep.videoUrl5);
                      const hasValidUrlSource = Boolean(v1 || v2 || v3 || v4 || v5);
                      const hasHikariPlayerField = ep.hikariPlayerEpisodeId !== undefined;
                      const hikariPlayerValidation = validateHikariPlayerEpisodeId(
                        ep.hikariPlayerEpisodeId,
                      );
                      const hasValidHikariId = Boolean(
                        hikariPlayerValidation.valid && hikariPlayerValidation.value,
                      );
                      const hasPlayableSource = hasValidUrlSource || hasValidHikariId;
                      const published = ep.published === true && hasPlayableSource;
                      const epTitle = ep.title?.trim() || `Episódio ${ep.number}`;
                      const badgesPatch = resolveEpisodeBadgesPatch({
                        recentBadges: ep.recentBadges,
                      });
                      const audioPatch = resolveEpisodeAudioPatch({
                        audio: ep.audio,
                      });

                      await tx.query(
                        `INSERT INTO "catalog_episode" (
                           "id", "animeId", "seasonNumber", "number",
                           "title", "thumbnail", "duration", "synopsis",
                           "videoUrl", "videoUrl2", "videoUrl3", "videoUrl4", "videoUrl5",
                           "hikari_player_episode_id", "audio",
                           "badge_lancamento", "badge_novo", "badge_final",
                           "published", "publishedAt", "createdAt", "updatedAt"
                         )
                         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $15, $23, $17, $18, $19, $14,
                                 CASE WHEN $14 = true THEN CURRENT_TIMESTAMP ELSE NULL END,
                                 CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
                         ON CONFLICT ("id") DO NOTHING;`,
                        [
                          ep.id,
                          targetAnimeId,
                          season.number,
                          ep.number,
                          epTitle,
                          ep.thumbnail?.trim() || null,
                          ep.duration?.trim() || null,
                          ep.synopsis?.trim() || null,
                          v1,
                          v2,
                          v3,
                          v4,
                          v5,
                          published,
                          hasHikariPlayerField ? hikariPlayerValidation.value : null,
                          hasHikariPlayerField,
                          badgesPatch.badgeLancamento,
                          badgesPatch.badgeNovo,
                          badgesPatch.badgeFinal,
                          badgesPatch.hasLancamentoField,
                          badgesPatch.hasNovoField,
                          badgesPatch.hasFinalField,
                          audioPatch.audio,
                          audioPatch.hasAudioField,
                        ],
                      );
                      importedEpisodes++;
                    }
                  }
                }
              });
            }

            if (importedEpisodeSources.length > 0) {
              await runWithConcurrency(
                importedEpisodeSources.map((item) => () =>
                  syncCatalogEpisodeSlotsToSources(item.episodeId, item.slots, {
                    replaceAnitube22: true,
                    skipProbe: true,
                    episodeAudio: item.episodeAudio,
                  }),
                ),
                SOURCE_SYNC_CONCURRENCY,
              );
            }

            // Importação de Configurações se houver
            let settingsInvalidation: { ok: boolean; error?: string } | undefined;
            if (settingsMap && typeof settingsMap === "object") {
              const savedSettings = await saveSettingsWithInvalidation(settingsMap as any);
              settingsInvalidation = savedSettings.cacheInvalidation;
              importedSettings = Object.keys(settingsMap).length;
            }

            // Invalidação geral de caches
            const epRes = await invalidateCatalogEpisodesCacheAsync(...Array.from(affectedAnimeIds));
            const homeEpRes = await invalidateHomePublicEpisodesCacheAsync({ skipHeroAndTrending: true });
            const recentRes = await invalidateHomeRecentlyAddedCacheAsync();
            const { invalidateSitemapCacheAsync } = await import("@/lib/seo");
            const sitemapRes = await invalidateSitemapCacheAsync();
            const baseInvalidation = await invalidateServerCatalogCachesAsync(undefined, {
              extraIds: Array.from(affectedAnimeIds),
            });
            const finalSettingsRes = await invalidatePublicSettingsCacheAsync();
            const cacheInvalidation = mergeCacheInvalidationReports(baseInvalidation, [
              { domain: "catalog_episodes", result: epRes },
              { domain: "home_episodes", result: homeEpRes },
              { domain: "home_recently_added", result: recentRes },
              { domain: "sitemap", result: sitemapRes },
              { domain: "public_settings", result: settingsInvalidation ?? finalSettingsRes },
            ]);

            return Response.json({
              ok: true,
              adminId,
              message: "Importação concluída com sucesso no Neon PostgreSQL!",
              imported: {
                animes: importedAnimes,
                seasons: importedSeasons,
                episodes: importedEpisodes,
                settings: importedSettings,
              },
              cacheInvalidation,
            });
          }

          return Response.json({ error: "Ação não suportada." }, { status: 400 });
        } catch (err) {
          if (err instanceof CrossSiteRequestError) {
            return Response.json({ error: "Origem cruzada não permitida." }, { status: err.status });
          }
          if (err instanceof AdminGuardError) {
            return Response.json({ error: err.message }, { status: err.status });
          }
    console.error("[api/admin/backup] Erro de importação:", err);
    return Response.json(
      { error: err instanceof Error ? err.message : "Erro interno durante a importação." },
      { status: 500 },
    );
  }
}

export const Route = createFileRoute("/api/admin/backup")({
  server: {
    handlers: {
      GET: ({ request }) => handleGetBackup({ request }),
      POST: ({ request }) => handlePostBackup({ request }),
    },
  },
});

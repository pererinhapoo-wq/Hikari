import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { assertSameSiteRequest, CrossSiteRequestError } from "@/lib/auth/isolation.server";
import { requireAdminUser, AdminGuardError } from "@/lib/auth/admin-guard";
import {
  getHikariAdminSql,
  resolveHikariAdminDatabaseUrl,
  withHikariAdminTransaction,
} from "@/lib/hikari-admin-db.server";
import { createHikariAdminHttpSql } from "@/lib/hikari-admin-http.server";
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
import { executeTursoEntitiesQuery } from "@/lib/turso-entities";
import { parseAnitube22PlayerUrl } from "@/lib/anitube22";
import { SOURCE_SYNC_CONCURRENCY, runWithConcurrency } from "@/lib/concurrency";
import { resolveEpisodeAudioPatch, resolveEpisodeBadgesPatch } from "@/lib/episode-writer";
import { normalizeEpisodeAudio, type EpisodeAudio } from "@/lib/types";
import {
  findMatchingTombstoneAliases,
  getAllAliasIdsForCanonical,
  inferIsDubbedFromTitles,
  normalizeIdentityTitle,
  parseEpisodeHistoryArray,
  parsePositiveIntId,
  mergeEpisodeHistory,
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

async function runHikariAdminExportQuery<T>(
  label: string,
  query: () => Promise<T>,
): Promise<T> {
  try {
    return await query();
  } catch (error) {
    const record = typeof error === "object" && error !== null
      ? error as { name?: unknown; message?: unknown; code?: unknown }
      : undefined;
    const rawMessage = error instanceof Error
      ? error.message
      : String(record?.message ?? error);
    const message = rawMessage.includes("://")
      ? "Erro de conexão; detalhe de URL omitido por segurança."
      : rawMessage;
    console.error("[api/admin/backup] Falha na consulta do HIKARI ADMIN:", {
      query: label,
      name: typeof record?.name === "string" ? record.name : "Error",
      code: typeof record?.code === "string" ? record.code : undefined,
      message,
    });
    throw new Error("Consulta do HIKARI ADMIN (" + label + ") falhou: " + message);
  }
}

export async function handleGetBackup({ request }: { request: Request }): Promise<Response> {
  try {
    assertSameSiteRequest();
    const adminId = await requireAdminUser(request);

          const url = new URL(request.url);
          const type = (url.searchParams.get("type") || "full").trim().toLowerCase();
          const now = new Date().toISOString().split("T")[0];

          // 1. Exportação de Configurações
          if (type === "settings") {
            const { loadAllSettingsFromDb } = await import(
              "@/lib/settings/settings.server"
            );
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

          // Pacote de transferência: lê apenas o banco administrativo e a programação
          // já publicada pela fonte ativa. Não grava no Turso nem consulta APIs de catálogo.
          if (type === "transfer") {
            const httpSql = createHikariAdminHttpSql();
            const [
              animeRows,
              seasonRows,
              episodeRows,
              sourceRows,
            ] = await Promise.all([
              runHikariAdminExportQuery("animes", () => httpSql(`
                SELECT "id", "title", "titleRomaji", "titleEnglish", "titleNative", "cover", "banner",
                       "synopsis", "score", "genres", "format", "status", "episodesCount",
                       "season", "year", "trailerId", "hidden", "anilistId", "malId", "kitsuId",
                       "duplicate_of_id" AS "duplicateOfId"
                FROM "catalog_anime" WHERE "archived_at" IS NULL ORDER BY "title" ASC
              `)),
              runHikariAdminExportQuery("temporadas", () => httpSql(`
                SELECT s."animeId", s."number", s."title", s."position"
                FROM "catalog_season" s
                INNER JOIN "catalog_anime" a ON a."id" = s."animeId"
                WHERE a."archived_at" IS NULL ORDER BY s."animeId", s."number"
              `)),
              runHikariAdminExportQuery("episódios", () => httpSql(`
                SELECT e."id", e."animeId", e."seasonNumber", e."number", e."title",
                       e."thumbnail", e."duration", e."synopsis", e."videoUrl", e."videoUrl2",
                       e."videoUrl3", e."videoUrl4", e."videoUrl5",
                       e."hikari_player_episode_id" AS "hikariPlayerEpisodeId", e."audio",
                       COALESCE(e."badge_lancamento", false) AS "badgeLancamento",
                       COALESCE(e."badge_novo", false) AS "badgeNovo",
                       COALESCE(e."badge_final", false) AS "badgeFinal", e."published"
                FROM "catalog_episode" e
                INNER JOIN "catalog_anime" a ON a."id" = e."animeId"
                WHERE a."archived_at" IS NULL
                ORDER BY e."animeId", e."seasonNumber", e."number"
              `)),
              runHikariAdminExportQuery("fontes de reprodução", () => httpSql(`
                SELECT es."id", es."episode_id" AS "episodeId", es."provider",
                       es."external_id" AS "externalId", es."lang", es."quality",
                       es."priority", es."status", es."fail_count" AS "failCount",
                       es."last_checked_at" AS "lastCheckedAt", es."name_path" AS "namePath",
                       es."url_path" AS "urlPath", es."img_url" AS "imageUrl",
                       es."page_url" AS "pageUrl", es."direct_url" AS "directUrl",
                       es."resolved_at" AS "resolvedAt", es."created_at" AS "createdAt"
                FROM "episode_sources" es
                INNER JOIN "catalog_episode" e ON e."id" = es."episode_id"
                INNER JOIN "catalog_anime" a ON a."id" = e."animeId"
                WHERE a."archived_at" IS NULL
                ORDER BY es."episode_id", es."priority", es."created_at"
              `)),
            ]);

            // As entidades são propriedade do banco Turso hikari-entities,
            // não do PostgreSQL administrativo. Não há fallback silencioso.
            const entityQueries = await Promise.all([
              executeTursoEntitiesQuery('SELECT "id", "name", "nativeName", "imageUrl", "description" FROM "catalog_character" ORDER BY "id"'),
              executeTursoEntitiesQuery('SELECT "id", "name", "logoUrl", "establishedYear", "description" FROM "catalog_studio" ORDER BY "id"'),
              executeTursoEntitiesQuery('SELECT "id", "name", "logoUrl", "website" FROM "catalog_company" ORDER BY "id"'),
              executeTursoEntitiesQuery('SELECT "id", "name", "nativeName", "imageUrl", "biography" FROM "catalog_person" ORDER BY "id"'),
              executeTursoEntitiesQuery('SELECT "animeId", "characterId", "role" FROM "anime_character" ORDER BY "animeId", "characterId"'),
              executeTursoEntitiesQuery('SELECT "animeId", "characterId", "personId", "language" FROM "character_voice_actor" ORDER BY "animeId", "characterId", "personId", "language"'),
              executeTursoEntitiesQuery('SELECT "animeId", "studioId", "isMain" FROM "anime_studio" ORDER BY "animeId", "studioId"'),
              executeTursoEntitiesQuery('SELECT "animeId", "companyId", "role" FROM "anime_company" ORDER BY "animeId", "companyId", "role"'),
              executeTursoEntitiesQuery('SELECT "animeId", "personId", "role" FROM "anime_staff" ORDER BY "animeId", "personId", "role"'),
            ]);
            const [
              characterResult, studioResult, companyResult, personResult,
              animeCharacterResult, voiceActorResult, animeStudioResult,
              animeCompanyResult, animeStaffResult,
            ] = entityQueries;
            const toPlainRows = (result: typeof characterResult) =>
              Array.from(result.rows, (row) => ({ ...row }));
            const characters = toPlainRows(characterResult);
            const studios = toPlainRows(studioResult);
            const companies = toPlainRows(companyResult);
            const people = toPlainRows(personResult);
            const animeCharacters = toPlainRows(animeCharacterResult);
            const voiceActors = toPlainRows(voiceActorResult);
            const animeStudios = toPlainRows(animeStudioResult);
            const animeCompanies = toPlainRows(animeCompanyResult);
            const animeStaff = toPlainRows(animeStaffResult);

            const episodesBySeason = new Map<string, any[]>();
            for (const ep of episodeRows as any[]) {
              const key = `${ep.animeId}_${ep.seasonNumber}`;
              const list = episodesBySeason.get(key) ?? [];
              list.push({
                id: ep.id, number: ep.number, title: ep.title, thumbnail: ep.thumbnail,
                duration: ep.duration, synopsis: ep.synopsis,
                videoUrl: sanitizePlayableVideoUrl(ep.videoUrl),
                videoUrl2: sanitizePlayableVideoUrl(ep.videoUrl2),
                videoUrl3: sanitizePlayableVideoUrl(ep.videoUrl3),
                videoUrl4: sanitizePlayableVideoUrl(ep.videoUrl4),
                videoUrl5: sanitizePlayableVideoUrl(ep.videoUrl5),
                hikariPlayerEpisodeId: ep.hikariPlayerEpisodeId ?? null,
                audio: normalizeEpisodeAudio(ep.audio),
                recentBadges: {
                  lancamento: Boolean(ep.badgeLancamento),
                  novo: Boolean(ep.badgeNovo),
                  final: Boolean(ep.badgeFinal),
                },
                published: Boolean(ep.published),
              });
              episodesBySeason.set(key, list);
            }

            const seasonsByAnime = new Map<string, any[]>();
            for (const season of seasonRows as any[]) {
              const list = seasonsByAnime.get(season.animeId) ?? [];
              list.push({
                number: season.number,
                title: season.title,
                position: season.position,
                episodes: episodesBySeason.get(`${season.animeId}_${season.number}`) ?? [],
              });
              seasonsByAnime.set(season.animeId, list);
            }

            const animes = (animeRows as any[]).map((anime) => {
              const labels = Array.isArray(anime.genres) ? anime.genres : [];
              return {
                id: anime.id,
                title: anime.title,
                titleRomaji: anime.titleRomaji ?? anime.title,
                titleEnglish: anime.titleEnglish,
                titleNative: anime.titleNative,
                anilistId: anime.anilistId ?? null,
                malId: anime.malId ?? null,
                kitsuId: anime.kitsuId ?? null,
                cover: anime.cover,
                banner: anime.banner,
                synopsis: anime.synopsis,
                score: anime.score,
                // O modelo atual do Hikari armazena gêneros e categorias juntos em genres.
                genres: labels,
                categories: labels,
                genreCategoryLabels: labels,
                categoryStorage: "merged_into_genres",
                format: anime.format,
                status: anime.status,
                episodesCount: anime.episodesCount,
                season: anime.season,
                year: anime.year,
                trailerId: anime.trailerId,
                hidden: Boolean(anime.hidden),
                duplicateOfId: anime.duplicateOfId ?? null,
                seasons: seasonsByAnime.get(anime.id) ?? [],
              };
            });

            const now = new Date();
            const month = Number(new Intl.DateTimeFormat("en", {
              timeZone: "America/Sao_Paulo", month: "numeric",
            }).format(now));
            const currentSeason = month >= 3 && month <= 5 ? "SPRING"
              : month >= 6 && month <= 8 ? "SUMMER"
              : month >= 9 && month <= 11 ? "FALL" : "WINTER";
            const currentYear = Number(new Intl.DateTimeFormat("en", {
              timeZone: "America/Sao_Paulo", year: "numeric",
            }).format(now));
            const seasonalAnime = animes.filter(
              (anime) => Number(anime.year) === currentYear && String(anime.season).toUpperCase() === currentSeason,
            );

            const payload = {
              version: "1.0",
              type: "hikari_turso_transfer",
              exportedAt: now.toISOString(),
              source: "hikari-admin-database",
              programmingSource: "not_persisted_in_local_database",
              notes: {
                catalogDataFromExternalApis: false,
                scheduleExported: false,
                scheduleReason: "O Hikari não possui tabela persistente local para snapshots do calendário Taizen; nenhuma API externa foi consultada.",
                genresAndCategories: "O schema administrativo armazena os rótulos no campo genres; os mesmos valores são expostos em categories como alias, sem deduplicação ou perda.",
                entitiesSource: "Turso hikari-entities",
                episodeSourcesSource: "Hikari Admin episode_sources",
                schedule: "Não exportado: não existe snapshot local persistente no schema atual.",
              },
              counts: {
                animes: animes.length,
                seasons: (seasonRows as any[]).length,
                episodes: (episodeRows as any[]).length,
                episodeSources: (sourceRows as any[]).length,
                characters: (characters as any[]).length,
                studios: (studios as any[]).length,
                companies: (companies as any[]).length,
                people: (people as any[]).length,
                animeCharacterRelations: (animeCharacters as any[]).length,
                voiceActorRelations: (voiceActors as any[]).length,
                animeStudioRelations: (animeStudios as any[]).length,
                animeCompanyRelations: (animeCompanies as any[]).length,
                animeStaffRelations: (animeStaff as any[]).length,
                seasonalAnime: seasonalAnime.length,
                calendarEntries: 0,
                todayEpisodes: 0,
              },
              catalog: { animes, seasonalAnime },
              entities: {
                characters, studios, companies, people,
                animeCharacters, voiceActors, animeStudios, animeCompanies, animeStaff,
              },
              playbackSources: sourceRows,
              programming: {
                status: "not_available_locally",
                timezone: "America/Sao_Paulo",
                calendar: [],
                today: [],
              },
            };

            return new Response(JSON.stringify(payload), {
              headers: {
                "Content-Type": "application/json; charset=utf-8",
                "Content-Disposition": `attachment; filename="hikari-turso-transfer-${now.toISOString().slice(0, 10)}.json"`,
                "Cache-Control": "no-store",
              },
            });
          }

          const sql = await getHikariAdminSql();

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
          const { loadAllSettingsFromDb } = await import(
            "@/lib/settings/settings.server"
          );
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
          const record = typeof err === "object" && err !== null
            ? err as { name?: unknown; message?: unknown; code?: unknown }
            : undefined;
          const rawMessage = err instanceof Error
            ? err.message
            : String(record?.message ?? err);
          const message = rawMessage.includes("://")
      ? "Erro de conexão; detalhe de URL omitido por segurança."
      : rawMessage;
          console.error("[api/admin/backup] Erro na exportação:", {
            name: typeof record?.name === "string" ? record.name : "Error",
            code: typeof record?.code === "string" ? record.code : undefined,
            message,
          });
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

          // 1. Validação Prévia / Dry-Run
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
            let totalSeasons = 0;
            let totalEpisodes = 0;

            for (const a of animesList) {
              totalSeasons += a.seasons?.length || 0;
              for (const s of a.seasons || []) {
                totalEpisodes += s.episodes?.length || 0;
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
              await withHikariAdminTransaction(async (tx) => {
                for (const anime of animesList) {
                  const animeTitle =
                    anime.titleRomaji?.trim() ||
                    anime.titleEnglish?.trim() ||
                    anime.titleNative?.trim() ||
                    anime.id;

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

                  const isDubbed = Boolean(
                    inferIsDubbedFromTitles({
                      id: anime.id,
                      title: animeTitle,
                      titleRomaji: anime.titleRomaji,
                      titleEnglish: anime.titleEnglish,
                      titleNative: anime.titleNative,
                      duplicateOfId: cleanDuplicateOfId,
                    }),
                  );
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
                    duplicateOfId: cleanDuplicateOfId,
                  }, { includeUserSnapshotFallback: false });
                  const rawTargetId = reregResolution.targetId || anime.id;
                  const isVolatileTarget =
                    !rawTargetId ||
                    rawTargetId.trim().toLowerCase() === "new" ||
                    rawTargetId.trim().toLowerCase().startsWith("temp-");
                  const targetAnimeId = isVolatileTarget
                    ? `local-${crypto.randomUUID()}`
                    : rawTargetId.trim();

                  const existingRows = await tx.query<CatalogAnimeIdentityRow>(
                    `SELECT "id", "title", "titleRomaji", "titleEnglish", "titleNative",
                            "anilistId", "malId", "kitsuId", "format", "year",
                            "hidden", "archived_at", "episode_history", "duplicate_of_id"
                     FROM "catalog_anime"
                     WHERE "id" = $1
                        OR "id" = $5
                        OR ($2::int IS NOT NULL AND "anilistId" = $2)
                        OR ($3::int IS NOT NULL AND "malId" = $3)
                        OR ($4::int IS NOT NULL AND "kitsuId" = $4);`,
                    [
                      targetAnimeId,
                      inferredAnilistId,
                      inferredMalId,
                      inferredKitsuId,
                      anime.id,
                    ],
                  );

                  const activeRows = existingRows.filter((r) => !r.archived_at);
                  let resolvedAnilistId = inferredAnilistId;
                  let resolvedMalId = inferredMalId;
                  let resolvedKitsuId = inferredKitsuId;

                  for (const r of activeRows) {
                    if (r.id === targetAnimeId) continue;
                    if (resolvedAnilistId !== null && r.anilistId === resolvedAnilistId) {
                      resolvedAnilistId = null;
                    }
                    if (resolvedMalId !== null && r.malId === resolvedMalId) {
                      resolvedMalId = null;
                    }
                    if (resolvedKitsuId !== null && r.kitsuId === resolvedKitsuId) {
                      resolvedKitsuId = null;
                    }
                  }

                  if (resolvedAnilistId !== null) {
                    await tx.query(
                      `UPDATE "catalog_anime"
                       SET "anilistId" = NULL
                       WHERE "id" <> $1 AND "archived_at" IS NOT NULL AND "anilistId" = $2;`,
                      [targetAnimeId, resolvedAnilistId],
                    );
                  }
                  if (resolvedMalId !== null) {
                    await tx.query(
                      `UPDATE "catalog_anime"
                       SET "malId" = NULL
                       WHERE "id" <> $1 AND "archived_at" IS NOT NULL AND "malId" = $2;`,
                      [targetAnimeId, resolvedMalId],
                    );
                  }
                  if (resolvedKitsuId !== null) {
                    await tx.query(
                      `UPDATE "catalog_anime"
                       SET "kitsuId" = NULL
                       WHERE "id" <> $1 AND "archived_at" IS NOT NULL AND "kitsuId" = $2;`,
                      [targetAnimeId, resolvedKitsuId],
                    );
                  }

                  const previousRow = existingRows.find((r) => r.id === targetAnimeId) ?? null;

                  const isExistingRowCompatibleArchived = (
                    row: CatalogAnimeIdentityRow,
                  ): boolean => {
                    if (!row.archived_at || row.id === targetAnimeId) return false;
                    if (rowIsDubbed(row) !== isDubbed) return false;
                    const anilistConflict =
                      resolvedAnilistId !== null &&
                      row.anilistId !== null &&
                      row.anilistId !== resolvedAnilistId;
                    const malConflict =
                      resolvedMalId !== null &&
                      row.malId !== null &&
                      row.malId !== resolvedMalId;
                    const kitsuConflict =
                      resolvedKitsuId !== null &&
                      row.kitsuId !== null &&
                      row.kitsuId !== resolvedKitsuId;
                    return !anilistConflict && !malConflict && !kitsuConflict;
                  };

                  const matchingTombstones = reregResolution.ambiguous
                    ? []
                    : await findMatchingTombstoneAliases(tx, {
                        id: anime.id,
                        anilistId: resolvedAnilistId,
                        malId: resolvedMalId,
                        kitsuId: resolvedKitsuId,
                        title: animeTitle,
                        titleRomaji: anime.titleRomaji,
                        titleEnglish: anime.titleEnglish,
                        titleNative: anime.titleNative,
                        format: anime.format,
                        year: anime.year,
                        isDubbed,
                        duplicateOfId: cleanDuplicateOfId,
                      });
                  let mergedHistory: EpisodeHistoryEntry[] = mergeEpisodeHistory(
                    parseEpisodeHistoryArray(previousRow?.episode_history),
                    reregResolution.mergedEpisodeHistory,
                  );
                  for (const t of matchingTombstones) {
                    mergedHistory = mergeEpisodeHistory(
                      mergedHistory,
                      parseEpisodeHistoryArray(t.episode_history),
                    );
                  }
                  if (!reregResolution.ambiguous) {
                    for (const row of existingRows) {
                      if (isExistingRowCompatibleArchived(row)) {
                        mergedHistory = mergeEpisodeHistory(
                          mergedHistory,
                          parseEpisodeHistoryArray(row.episode_history),
                        );
                      }
                    }
                  }
                  const normTitle = normalizeIdentityTitle(animeTitle);
                  const hiddenProvided =
                    anime.hidden !== undefined && anime.hidden !== null;

                  const savedAnimeRows = await tx.query<{
                    id: string;
                    anilistId: number | null;
                    malId: number | null;
                    kitsuId: number | null;
                  }>(
                    `INSERT INTO "catalog_anime" (
                       "id", "title", "anilistId", "malId", "kitsuId",
                       "titleEnglish", "titleNative",
                       "cover", "banner", "synopsis",
                       "format", "status", "episodesCount", "season",
                       "year", "genres", "trailerId",
                       "hidden", "score", "title_norm", "archived_at", "episode_history",
                       "duplicate_of_id",
                       "createdAt", "updatedAt"
                     )
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, NULL, $21::jsonb, $22, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
                     ON CONFLICT ("id") DO UPDATE
                     SET
                       "title" = COALESCE(EXCLUDED."title", "catalog_anime"."title"),
                       "anilistId" = COALESCE(EXCLUDED."anilistId", "catalog_anime"."anilistId"),
                       "malId" = COALESCE(EXCLUDED."malId", "catalog_anime"."malId"),
                       "kitsuId" = COALESCE(EXCLUDED."kitsuId", "catalog_anime"."kitsuId"),
                       "titleEnglish" = COALESCE(EXCLUDED."titleEnglish", "catalog_anime"."titleEnglish"),
                       "titleNative" = COALESCE(EXCLUDED."titleNative", "catalog_anime"."titleNative"),
                       "cover" = COALESCE(NULLIF("catalog_anime"."cover", ''), NULLIF(EXCLUDED."cover", '')),
                       "banner" = COALESCE(NULLIF("catalog_anime"."banner", ''), NULLIF(EXCLUDED."banner", '')),
                       "synopsis" = COALESCE(EXCLUDED."synopsis", "catalog_anime"."synopsis"),
                       "format" = COALESCE(EXCLUDED."format", "catalog_anime"."format"),
                       "status" = COALESCE(EXCLUDED."status", "catalog_anime"."status"),
                       "episodesCount" = COALESCE(EXCLUDED."episodesCount", "catalog_anime"."episodesCount"),
                       "season" = COALESCE(EXCLUDED."season", "catalog_anime"."season"),
                       "year" = COALESCE(EXCLUDED."year", "catalog_anime"."year"),
                       "genres" = CASE WHEN cardinality(EXCLUDED."genres") > 0 THEN EXCLUDED."genres" ELSE "catalog_anime"."genres" END,
                       "trailerId" = COALESCE(EXCLUDED."trailerId", "catalog_anime"."trailerId"),
                       "hidden" = CASE
                         WHEN $23::boolean THEN EXCLUDED."hidden"
                         WHEN "catalog_anime"."archived_at" IS NOT NULL THEN false
                         ELSE "catalog_anime"."hidden"
                       END,
                       "score" = EXCLUDED."score",
                       "title_norm" = COALESCE(NULLIF(EXCLUDED."title_norm", ''), "catalog_anime"."title_norm"),
                       "archived_at" = NULL,
                       "episode_history" = EXCLUDED."episode_history",
                       "duplicate_of_id" = COALESCE(NULLIF(EXCLUDED."duplicate_of_id", ''), "catalog_anime"."duplicate_of_id"),
                       "updatedAt" = CURRENT_TIMESTAMP
                     RETURNING "id", "anilistId", "malId", "kitsuId";`,
                    [
                      targetAnimeId,
                      animeTitle,
                      resolvedAnilistId,
                      resolvedMalId,
                      resolvedKitsuId,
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
                      JSON.stringify(mergedHistory),
                      cleanDuplicateOfId,
                      hiddenProvided,
                    ],
                  );
                  const savedAnimeRow = savedAnimeRows[0];

                  await tx.query(
                    `DELETE FROM "catalog_anime_id_alias" WHERE "old_id" = $1;`,
                    [targetAnimeId],
                  );

                  const existingAnimeIdRow = existingRows.find((r) => r.id === anime.id);
                  const animeIdIsConflictingExisting = Boolean(
                    existingAnimeIdRow &&
                      existingAnimeIdRow.id !== targetAnimeId &&
                      (!existingAnimeIdRow.archived_at ||
                        !isExistingRowCompatibleArchived(existingAnimeIdRow)),
                  );

                  const oldIdsSet = new Set<string>();
                  if (
                    anime.id &&
                    anime.id.toLowerCase() !== "new" &&
                    anime.id !== targetAnimeId &&
                    !reregResolution.ambiguous &&
                    !animeIdIsConflictingExisting
                  ) {
                    oldIdsSet.add(anime.id);
                  }
                  for (const srcId of reregResolution.sourceOldIds) {
                    if (srcId && srcId.toLowerCase() !== "new" && srcId !== targetAnimeId) {
                      oldIdsSet.add(srcId);
                    }
                  }
                  for (const t of matchingTombstones) {
                    if (t.old_id !== targetAnimeId) oldIdsSet.add(t.old_id);
                  }
                  if (!reregResolution.ambiguous) {
                    for (const row of existingRows) {
                      if (row.id !== targetAnimeId && isExistingRowCompatibleArchived(row)) {
                        oldIdsSet.add(row.id);
                      }
                    }
                  }
                  for (const pointing of await getAllAliasIdsForCanonical(tx, targetAnimeId)) {
                    if (pointing !== targetAnimeId) oldIdsSet.add(pointing);
                  }
                  const oldIds = Array.from(oldIdsSet);

                  for (const oldId of oldIds) {
                    await upsertAliasMapping(tx, {
                      oldId,
                      currentId: targetAnimeId,
                      anilistId: savedAnimeRow?.anilistId ?? resolvedAnilistId,
                      malId: savedAnimeRow?.malId ?? resolvedMalId,
                      kitsuId: savedAnimeRow?.kitsuId ?? resolvedKitsuId,
                      titleNorm: normTitle || null,
                      format: anime.format ?? null,
                      year: anime.year ?? null,
                      isDubbed,
                      episodeHistory: mergedHistory,
                      archivedAt: null,
                    });
                    affectedAnimeIds.add(oldId);
                  }

                  affectedAnimeIds.add(targetAnimeId);
                  if (anime.id !== targetAnimeId) {
                    affectedAnimeIds.add(anime.id);
                  }
                  importedAnimes++;

                  for (const season of anime.seasons || []) {
                    const sTitle = season.title?.trim() || `Temporada ${season.number}`;
                    const sPos = season.position ?? (season.number - 1);

                    await tx.query(
                      `INSERT INTO "catalog_season" ("animeId", "number", "title", "position", "createdAt")
                       VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP)
                       ON CONFLICT ("animeId", "number") DO UPDATE
                       SET "title" = COALESCE(EXCLUDED."title", "catalog_season"."title"),
                           "position" = EXCLUDED."position";`,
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
                      if (
                        hasHikariPlayerField &&
                        !hikariPlayerValidation.valid &&
                        !hasValidUrlSource
                      ) {
                        throw new Error(
                          `Episódio ${ep.number} (${targetAnimeId}): ${hikariPlayerValidation.error}`,
                        );
                      }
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
                         ON CONFLICT ("id") DO UPDATE
                         SET
                           "seasonNumber" = EXCLUDED."seasonNumber",
                           "number" = EXCLUDED."number",
                           "title" = COALESCE(EXCLUDED."title", "catalog_episode"."title"),
                           "thumbnail" = COALESCE(EXCLUDED."thumbnail", "catalog_episode"."thumbnail"),
                           "duration" = COALESCE(EXCLUDED."duration", "catalog_episode"."duration"),
                           "synopsis" = COALESCE(EXCLUDED."synopsis", "catalog_episode"."synopsis"),
                           "videoUrl" = EXCLUDED."videoUrl",
                           "videoUrl2" = EXCLUDED."videoUrl2",
                           "videoUrl3" = EXCLUDED."videoUrl3",
                           "videoUrl4" = EXCLUDED."videoUrl4",
                           "videoUrl5" = EXCLUDED."videoUrl5",
                           "hikari_player_episode_id" = CASE
                             WHEN $16 = true THEN EXCLUDED."hikari_player_episode_id"
                             ELSE "catalog_episode"."hikari_player_episode_id"
                           END,
                           "audio" = CASE
                             WHEN $24 = true THEN EXCLUDED."audio"
                             ELSE "catalog_episode"."audio"
                           END,
                           "badge_lancamento" = CASE
                             WHEN $20 = true THEN EXCLUDED."badge_lancamento"
                             ELSE "catalog_episode"."badge_lancamento"
                           END,
                           "badge_novo" = CASE
                             WHEN $21 = true THEN EXCLUDED."badge_novo"
                             ELSE "catalog_episode"."badge_novo"
                           END,
                           "badge_final" = CASE
                             WHEN $22 = true THEN EXCLUDED."badge_final"
                             ELSE "catalog_episode"."badge_final"
                           END,
                           "published" = EXCLUDED."published",
                           "updatedAt" = CURRENT_TIMESTAMP;`,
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
                      const candidateSlots = [
                        { url: v1, priority: 0 },
                        { url: v2, priority: 1 },
                        { url: v3, priority: 2 },
                        { url: v4, priority: 3 },
                        { url: v5, priority: 4 },
                      ];
                      if (candidateSlots.some((slot) => Boolean(slot.url && parseAnitube22PlayerUrl(slot.url)))) {
                        importedEpisodeSources.push({
                          episodeId: ep.id,
                          episodeAudio: audioPatch.audio,
                          slots: candidateSlots,
                        });
                      }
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
              const { saveSettingsWithInvalidation } = await import(
                "@/lib/settings/settings.server"
              );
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
            const { invalidatePublicSettingsCacheAsync } = await import(
              "@/lib/settings/settings.server"
            );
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

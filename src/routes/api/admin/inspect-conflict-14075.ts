import { createFileRoute } from "@tanstack/react-router";
import { assertSameSiteRequest, CrossSiteRequestError } from "@/lib/auth/isolation.server";
import { AdminGuardError, requireAdminUser } from "@/lib/auth/admin-guard";
import { getSql } from "@/lib/db";
import { createReadOnlySql, ReadOnlyGuardError, sanitizeCalendarSyncErrorMessage } from "@/lib/calendar-sync.server";

export const Route = createFileRoute("/api/admin/inspect-conflict-14075")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        try {
          assertSameSiteRequest();
          const adminId = await requireAdminUser(request);

          const baseSql = await getSql();
          const audit = {
            selectQueriesCount: 0,
            blockedWritesCount: 0,
            redisWritesCount: 0,
            tursoSyncCallsCount: 0,
          };
          const roSql = createReadOnlySql(baseSql, audit);

          const searchKeys = ["anilist-14075", "kitsu-7078"];
          const searchAnilistIds = [14075];
          const searchKitsuIds = ["7078", 7078];

          // Parameterized SELECT query
          const animeRows = await roSql.query(
            `SELECT 
               id, "anilistId", "malId", "kitsuId", title, english, romaji, native, 
               synonyms, format, year, season, status, dub, "manual_fields", 
               archived_at, duplicate_of_id, "createdAt", "updatedAt"
             FROM "catalog_anime"
             WHERE id = ANY($1::text[]) 
                OR "anilistId" = ANY($2::int[])
                OR "kitsuId":text = ANY($3::text[])`,
            [searchKeys, searchAnilistIds, searchKitsuIds.map(String)]
          );

          const detailedRecords = [];

          for (const anime of animeRows) {
            const aid = anime.id;

            // 5. Seasons count and IDs
            const seasons = await roSql.query(
              `SELECT id, number, title FROM "catalog_season" WHERE "animeId" = $1 ORDER BY number ASC;`,
              [aid]
            );

            // 6. Episodes count and IDs
            const episodes = await roSql.query(
              `SELECT id, episode, title FROM "catalog_episode" WHERE "animeId" = $1 ORDER BY episode ASC;`,
              [aid]
            );

            // 7. Aliases
            let animeAliasRows: any[] = [];
            try {
              animeAliasRows = await roSql.query(
                `SELECT alias FROM "anime_alias" WHERE "animeId" = $1;`,
                [aid]
              );
            } catch {
              // table might not exist
            }

            let idAliasRows: any[] = [];
            try {
              idAliasRows = await roSql.query(
                `SELECT * FROM "catalog_anime_id_alias" WHERE "animeId" = $1 OR "aliasId" = $1;`,
                [aid]
              );
            } catch {
              // table might not exist
            }

            // 8. Aggregate reference/dependency counts (no personal data)
            let scheduleCount = 0;
            try {
              const res = await roSql.query(
                `SELECT COUNT(*) as cnt FROM "catalog_airing_schedule" WHERE "animeId" = $1;`,
                [aid]
              );
              scheduleCount = Number(res[0]?.cnt || 0);
            } catch {}

            let favoritesCount = 0;
            try {
              const res = await roSql.query(
                `SELECT COUNT(*) as cnt FROM "user_favorites" WHERE "animeId" = $1;`,
                [aid]
              );
              favoritesCount = Number(res[0]?.cnt || 0);
            } catch {}

            let progressCount = 0;
            try {
              const res = await roSql.query(
                `SELECT COUNT(*) as cnt FROM "user_progress" WHERE "animeId" = $1;`,
                [aid]
              );
              progressCount = Number(res[0]?.cnt || 0);
            } catch {}

            let commentsCount = 0;
            try {
              const res = await roSql.query(
                `SELECT COUNT(*) as cnt FROM "comments" WHERE "animeId" = $1;`,
                [aid]
              );
              commentsCount = Number(res[0]?.cnt || 0);
            } catch {}

            detailedRecords.push({
              anime,
              seasons: {
                count: seasons.length,
                items: seasons,
              },
              episodes: {
                count: episodes.length,
                items: episodes,
              },
              aliases: {
                animeAlias: animeAliasRows.map((r: any) => r.alias),
                catalogAnimeIdAlias: idAliasRows,
              },
              dependencies: {
                airingScheduleCount: scheduleCount,
                userFavoritesCount: favoritesCount,
                userProgressCount: progressCount,
                commentsCount: commentsCount,
              },
            });
          }

          return Response.json({
            ok: true,
            adminId,
            consultedAt: new Date().toISOString(),
            zeroWritesPerformed: true,
            readOnlyAudit: audit,
            recordsFoundCount: detailedRecords.length,
            records: detailedRecords,
            searchedKeys: {
              ids: searchKeys,
              anilistIds: searchAnilistIds,
              kitsuIds: searchKitsuIds,
            },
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
          if (err instanceof ReadOnlyGuardError) {
            return Response.json({ error: "Violação da política de somente leitura." }, { status: 403 });
          }
          console.error(
            "[api/admin/inspect-conflict-14075] Erro:",
            sanitizeCalendarSyncErrorMessage(err instanceof Error ? err.message : String(err)),
          );
          return Response.json(
            { error: "Erro interno ao inspecionar conflito de identidade." },
            { status: 500 },
          );
        }
      },
    },
  },
});

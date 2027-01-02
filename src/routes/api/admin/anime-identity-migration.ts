import { createFileRoute } from "@tanstack/react-router";
import { assertSameSiteRequest, CrossSiteRequestError } from "@/lib/auth/isolation.server";
import { requireAdminUser, AdminGuardError } from "@/lib/auth/admin-guard";
import { getHikariAdminSql } from "@/lib/hikari-admin-db.server";
import { getProfileSql } from "@/lib/profile-db";
import { getCommentsSql } from "@/lib/comments-db";
import { getOperationsSql } from "@/lib/operations-db";
import { getCore2Sql } from "@/lib/core2-db";
import { getTursoEntitiesClient } from "@/lib/turso-entities";

type SqlReader = {
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<T[]>;
};

type ReferenceCount = {
  table: string;
  column: string;
  count: number;
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function quoteIdentifier(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

async function inspectPostgresReferences(
  sql: SqlReader,
  oldId: string,
): Promise<ReferenceCount[]> {
  const columns = await sql.query<{ table_name: string; column_name: string }>(
    `SELECT c.table_name, c.column_name
     FROM information_schema.columns c
     JOIN information_schema.tables t
       ON t.table_schema = c.table_schema AND t.table_name = c.table_name
     WHERE c.table_schema = 'public'
       AND t.table_type = 'BASE TABLE'
       AND c.column_name IN ('animeId', 'anime_id')
     ORDER BY c.table_name, c.column_name`,
  );

  const refs: ReferenceCount[] = [];
  for (const item of columns) {
    const table = quoteIdentifier(item.table_name);
    const column = quoteIdentifier(item.column_name);
    const rows = await sql.query<{ count: string | number }>(
      `SELECT COUNT(*)::bigint AS count FROM ${table} WHERE ${column} = $1`,
      [oldId],
    );
    const count = Number(rows[0]?.count ?? 0);
    if (count > 0) {
      refs.push({ table: item.table_name, column: item.column_name, count });
    }
  }
  return refs;
}

async function inspectPostgresStructuredReferences(
  sql: SqlReader,
  identifiers: string[],
): Promise<ReferenceCount[]> {
  if (identifiers.length === 0) return [];
  const columns = await sql.query<{ table_name: string; column_name: string }>(
    `SELECT c.table_name, c.column_name
     FROM information_schema.columns c
     JOIN information_schema.tables t
       ON t.table_schema = c.table_schema AND t.table_name = c.table_name
     WHERE c.table_schema = 'public'
       AND t.table_type = 'BASE TABLE'
       AND c.column_name IN ('animeSnapshot', 'episode_history', 'metadata', 'payload')
     ORDER BY c.table_name, c.column_name`,
  );
  const patterns = identifiers.map((id) => `%${id}%`);
  const refs: ReferenceCount[] = [];
  for (const item of columns) {
    const table = quoteIdentifier(item.table_name);
    const column = quoteIdentifier(item.column_name);
    const rows = await sql.query<{ count: string | number }>(
      `SELECT COUNT(*)::bigint AS count
       FROM ${table}
       WHERE ${column}::text ILIKE ANY($1::text[])`,
      [patterns],
    );
    const count = Number(rows[0]?.count ?? 0);
    if (count > 0) refs.push({ table: item.table_name, column: item.column_name, count });
  }
  return refs;
}

async function inspectPostgresEpisodeReferences(
  sql: SqlReader,
  episodeIds: string[],
): Promise<ReferenceCount[]> {
  if (episodeIds.length === 0) return [];
  const columns = await sql.query<{ table_name: string; column_name: string }>(
    `SELECT c.table_name, c.column_name
     FROM information_schema.columns c
     JOIN information_schema.tables t
       ON t.table_schema = c.table_schema AND t.table_name = c.table_name
     WHERE c.table_schema = 'public'
       AND t.table_type = 'BASE TABLE'
       AND c.column_name IN ('episodeId', 'episode_id', 'hikari_player_episode_id')
     ORDER BY c.table_name, c.column_name`,
  );
  const refs: ReferenceCount[] = [];
  for (const item of columns) {
    const table = quoteIdentifier(item.table_name);
    const column = quoteIdentifier(item.column_name);
    const rows = await sql.query<{ count: string | number }>(
      `SELECT COUNT(*)::bigint AS count FROM ${table} WHERE ${column} = ANY($1::text[])`,
      [episodeIds],
    );
    const count = Number(rows[0]?.count ?? 0);
    if (count > 0) refs.push({ table: item.table_name, column: item.column_name, count });
  }
  return refs;
}

async function inspectEntitiesReferences(
  client: NonNullable<ReturnType<typeof getTursoEntitiesClient>>,
  oldId: string,
): Promise<ReferenceCount[]> {
  const tables = await client.execute(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`,
  );
  const refs: ReferenceCount[] = [];
  for (const raw of tables.rows) {
    const tableName = String((raw as Record<string, unknown>).name ?? "");
    if (!tableName) continue;
    const columns = await client.execute(`PRAGMA table_info(${quoteIdentifier(tableName)})`);
    const hasAnimeId = columns.rows.some((column) => {
      const name = String((column as Record<string, unknown>).name ?? "");
      return name === "animeId" || name === "anime_id";
    });
    if (!hasAnimeId) continue;
    const columnName = columns.rows
      .map((column) => String((column as Record<string, unknown>).name ?? ""))
      .find((name) => name === "animeId" || name === "anime_id");
    if (!columnName) continue;
    const result = await client.execute({
      sql: `SELECT COUNT(*) AS count FROM ${quoteIdentifier(tableName)} WHERE ${quoteIdentifier(columnName)} = ?`,
      args: [oldId],
    });
    const count = Number((result.rows[0] as Record<string, unknown> | undefined)?.count ?? 0);
    if (count > 0) refs.push({ table: tableName, column: columnName, count });
  }
  return refs;
}

export const Route = createFileRoute("/api/admin/anime-identity-migration")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        try {
          assertSameSiteRequest();
          await requireAdminUser(request);

          let body: unknown;
          try {
            body = await request.json();
          } catch {
            return Response.json({ error: "JSON inválido." }, { status: 400 });
          }

          const input = body as { oldId?: unknown; newId?: unknown; dryRun?: unknown } | null;
          const oldId = typeof input?.oldId === "string" ? input.oldId.trim() : "";
          const newId = typeof input?.newId === "string" ? input.newId.trim() : "";
          if (!oldId || !UUID_RE.test(newId) || input?.dryRun !== true) {
            return Response.json({
              error: "Informe oldId, newId UUID e dryRun=true. Este endpoint é somente de prévia; não executa alterações.",
              code: "INVALID_IDENTITY_MIGRATION_PREVIEW",
            }, { status: 400 });
          }
          if (oldId === newId) {
            return Response.json({ error: "Os IDs antigo e novo precisam ser diferentes." }, { status: 400 });
          }

          const [adminSql, profileSql, commentsSql, operationsSql, core2Sql] = await Promise.all([
            getHikariAdminSql(),
            getProfileSql(),
            getCommentsSql(),
            getOperationsSql(),
            getCore2Sql(),
          ]);

          const sourceEpisodes = await adminSql.query<{
            id: string;
            hikari_player_episode_id: string | null;
          }>(
            `SELECT "id", "hikari_player_episode_id"
             FROM "catalog_episode"
             WHERE "animeId" = $1
             ORDER BY "seasonNumber", "number", "audio", "id"`,
            [oldId],
          );
          const episodeIds = sourceEpisodes.map((row) => String(row.id)).filter(Boolean);
          const playerEpisodeIds = sourceEpisodes
            .map((row) => String(row.hikari_player_episode_id ?? "").trim())
            .filter(Boolean);
          const episodeReferenceIds = [...new Set([...episodeIds, ...playerEpisodeIds])];

          const identityTokens = [oldId, ...episodeReferenceIds];
          const [
            adminRefs, profileRefs, commentsRefs, operationsRefs, core2Refs,
            adminEpisodeRefs, profileEpisodeRefs, commentsEpisodeRefs, operationsEpisodeRefs, core2EpisodeRefs,
            adminStructuredRefs, profileStructuredRefs, commentsStructuredRefs, operationsStructuredRefs, core2StructuredRefs,
            core2Calendar, core2Episodes,
          ] = await Promise.all([
            inspectPostgresReferences(adminSql, oldId),
            inspectPostgresReferences(profileSql, oldId),
            inspectPostgresReferences(commentsSql, oldId),
            inspectPostgresReferences(operationsSql, oldId),
            inspectPostgresReferences(core2Sql, oldId),
            inspectPostgresEpisodeReferences(adminSql, episodeReferenceIds),
            inspectPostgresEpisodeReferences(profileSql, episodeReferenceIds),
            inspectPostgresEpisodeReferences(commentsSql, episodeReferenceIds),
            inspectPostgresEpisodeReferences(operationsSql, episodeReferenceIds),
            inspectPostgresEpisodeReferences(core2Sql, episodeReferenceIds),
            inspectPostgresStructuredReferences(adminSql, identityTokens),
            inspectPostgresStructuredReferences(profileSql, identityTokens),
            inspectPostgresStructuredReferences(commentsSql, identityTokens),
            inspectPostgresStructuredReferences(operationsSql, identityTokens),
            inspectPostgresStructuredReferences(core2Sql, identityTokens),
            core2Sql.query<{ schedules: number; anilist20Schedules: number; recurrences: number }>(
              `SELECT
                 (SELECT COUNT(*)::int FROM "catalog_airing_schedule" WHERE "animeId" = $1) AS schedules,
                 (SELECT COUNT(*)::int FROM "catalog_airing_schedule" WHERE "anilistId" = 20) AS "anilist20Schedules",
                 (SELECT COUNT(*)::int FROM "catalog_weekly_recurrence" WHERE "animeId" = $1) AS recurrences`,
              [oldId],
            ),
            core2Sql.query<{
              id: string;
              animeId: string;
              seasonNumber: number;
              number: number;
              audio: string | null;
              published: boolean;
              sync_source: string | null;
            }>(
              `SELECT "id", "animeId", "seasonNumber", "number", "audio", "published", "sync_source"
               FROM "catalog_episode"
               WHERE "animeId" = $1
               ORDER BY "seasonNumber", "number", "audio", "id"`,
              [oldId],
            ),
          ]);

          const [sourceAnime, targetAnime, aliasRows] = await Promise.all([
            adminSql.query<{ id: string; title: string; anilistId: number | null; malId: number | null; kitsuId: number | null; archived_at: string | null }>(
              `SELECT "id", "title", "anilistId", "malId", "kitsuId", "archived_at"
               FROM "catalog_anime" WHERE "id" = $1 LIMIT 1`,
              [oldId],
            ),
            adminSql.query<{ id: string; title: string; anilistId: number | null; malId: number | null; kitsuId: number | null; archived_at: string | null }>(
              `SELECT "id", "title", "anilistId", "malId", "kitsuId", "archived_at"
               FROM "catalog_anime" WHERE "id" = $1 LIMIT 1`,
              [newId],
            ),
            adminSql.query<{ old_id: string; current_id: string | null; archived_at: string | null }>(
              `SELECT "old_id", "current_id", "archived_at"
               FROM "catalog_anime_id_alias"
               WHERE "old_id" = $1 OR "current_id" = $1
               ORDER BY "old_id"`,
              [oldId],
            ),
          ]);

          const entitiesClient = getTursoEntitiesClient();
          if (!entitiesClient) {
            return Response.json({
              error: "Turso hikari-entities não está configurado no runtime; prévia incompleta e nenhuma alteração foi feita.",
              code: "ENTITIES_DATABASE_UNAVAILABLE",
            }, { status: 503 });
          }
          const entitiesRefs = await inspectEntitiesReferences(entitiesClient, oldId);

          return Response.json({
            ok: true,
            dryRun: true,
            writable: false,
            oldId,
            newId,
            sourceAnime: sourceAnime[0] ?? null,
            targetAnime: targetAnime[0] ?? null,
            adminAliases: aliasRows,
            sourceEpisodeIds: episodeIds,
            sourcePlayerEpisodeIds: playerEpisodeIds,
            episodeReferences: {
              admin: adminEpisodeRefs,
              profile: profileEpisodeRefs,
              comments: commentsEpisodeRefs,
              operations: operationsEpisodeRefs,
              core2: core2EpisodeRefs,
            },
            structuredReferences: {
              admin: adminStructuredRefs,
              profile: profileStructuredRefs,
              comments: commentsStructuredRefs,
              operations: operationsStructuredRefs,
              core2: core2StructuredRefs,
            },
            core2Calendar: core2Calendar[0] ?? { schedules: 0, anilist20Schedules: 0, recurrences: 0 },
            core2Episodes,
            references: {
              admin: adminRefs,
              profile: profileRefs,
              comments: commentsRefs,
              operations: operationsRefs,
              core2: core2Refs,
              entities: entitiesRefs,
            },
            totals: {
              admin: adminRefs.reduce((sum, item) => sum + item.count, 0),
              profile: profileRefs.reduce((sum, item) => sum + item.count, 0),
              comments: commentsRefs.reduce((sum, item) => sum + item.count, 0),
              operations: operationsRefs.reduce((sum, item) => sum + item.count, 0),
              core2: core2Refs.reduce((sum, item) => sum + item.count, 0),
              entities: entitiesRefs.reduce((sum, item) => sum + item.count, 0),
            },
            note: "Prévia somente leitura. Inventaria animeId, episodeId/hikari_player_episode_id e ocorrências textuais nos campos nomeados de snapshots/metadata nos cinco bancos, além do calendário e episódios do CORE2. Cache externo ainda exige validação específica antes de qualquer migração.",
          });
        } catch (error) {
          if (error instanceof CrossSiteRequestError) {
            return Response.json({ error: "Origem cruzada não permitida." }, { status: error.status });
          }
          if (error instanceof AdminGuardError) {
            return Response.json({ error: error.message }, { status: error.status });
          }
          console.error("[api/admin/anime-identity-migration] preview failed:", error);
          return Response.json({
            error: "Não foi possível gerar a prévia da migração de identidade.",
            code: "IDENTITY_MIGRATION_PREVIEW_FAILED",
          }, { status: 500 });
        }
      },
    },
  },
});

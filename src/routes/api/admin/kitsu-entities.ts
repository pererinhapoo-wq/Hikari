import { createFileRoute } from "@tanstack/react-router";
import { getHikariAdminSql } from "@/lib/hikari-admin-db.server";
import { assertSameSiteRequest, CrossSiteRequestError } from "@/lib/auth/isolation.server";
import { requireAdminUser, AdminGuardError } from "@/lib/auth/admin-guard";
import { KitsuApiClient, sanitizeKitsuErrorMessage } from "@/lib/kitsu-import/kitsu-client.server";
import { mapKitsuAnimeBundle } from "@/lib/kitsu-import/mapper";
import { buildKitsuEntityStatements } from "@/lib/kitsu-import/importer.server";
import { getTursoEntitiesClient } from "@/lib/turso-entities";
import { inspectTursoEntitiesSchema } from "@/lib/turso-entities-schema.server";

export const Route = createFileRoute("/api/admin/kitsu-entities")({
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
          const kitsuId = Number((body as { kitsuId?: unknown } | null)?.kitsuId);
          const animeId = typeof (body as { animeId?: unknown } | null)?.animeId === "string"
            ? (body as { animeId: string }).animeId.trim()
            : "";
          const isHikariUuid =
            /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(animeId);
          if (!Number.isSafeInteger(kitsuId) || kitsuId <= 0 || !isHikariUuid) {
            return Response.json({
              error: "Informe um Kitsu ID válido e o UUID oficial do anime no Hikari Admin.",
              code: "INVALID_HIKARI_ANIME_ID",
            }, { status: 400 });
          }

          // Nunca associar entidades apenas com um ID recebido do navegador:
          // confirmar que o UUID existe no PostgreSQL Admin e pertence ao Kitsu ID informado.
          const adminSql = await getHikariAdminSql();
          const [adminAnime] = await adminSql.query<{ id: string }>(
            `SELECT "id" FROM "catalog_anime"
             WHERE "id" = $1 AND "kitsuId" = $2
             LIMIT 1`,
            [animeId, kitsuId],
          );
          if (!adminAnime) {
            return Response.json({
              error: "O anime não foi encontrado no PostgreSQL Admin com esse Kitsu ID. Salve o anime antes de importar personagens e relações.",
              code: "HIKARI_ANIME_NOT_CONFIRMED",
            }, { status: 409 });
          }

          const client = getTursoEntitiesClient();
          if (!client) {
            return Response.json({ error: "Turso Entities não está configurado." }, { status: 503 });
          }
          const schema = await inspectTursoEntitiesSchema({ clientOverride: client });
          if (!schema.schemaReady) {
            return Response.json({
              error: "O schema do Turso Entities não está pronto. Nenhuma entidade foi gravada.",
              missingTables: schema.missingTables,
              schemaVersion: schema.currentVersion,
            }, { status: 503 });
          }

          const kitsu = new KitsuApiClient();
          const anime = await kitsu.fetchAnimeById(kitsuId);
          if (!anime.item) {
            return Response.json({ error: "Anime não encontrado no Kitsu." }, { status: 404 });
          }

          const [characters, staff, productions] = await Promise.all([
            kitsu.fetchAnimeCharacters(kitsuId),
            kitsu.fetchAnimeStaff(kitsuId),
            kitsu.fetchAnimeProductions(kitsuId),
          ]);
          const relations = [
            ["personagens/dubladores", characters],
            ["equipe técnica", staff],
            ["estúdios/produtoras", productions],
          ] as const;
          const incomplete = relations
            .filter(([, result]) => result.truncated || result.incompleteResponse || result.maxPagesReachedWithoutEndConfirmation)
            .map(([label]) => label);
          if (incomplete.length > 0) {
            return Response.json({
              error: "O Kitsu retornou relações incompletas. Nenhuma entidade foi gravada; tente novamente.",
              incomplete,
            }, { status: 502 });
          }

          const bundle = mapKitsuAnimeBundle({
            anime: anime.item,
            animeIncluded: anime.included,
            charactersData: characters.data,
            charactersIncluded: characters.included,
            staffData: staff.data,
            staffIncluded: staff.included,
            productionsData: productions.data,
            productionsIncluded: productions.included,
            episodesData: [],
          });
          // Todas as relações devem apontar para o ID efetivamente salvo no catálogo Admin.
          bundle.animeCharacters = bundle.animeCharacters.map((relation) => ({ ...relation, animeId }));
          bundle.voiceActors = bundle.voiceActors.map((relation) => ({ ...relation, animeId }));
          bundle.animeStudios = bundle.animeStudios.map((relation) => ({ ...relation, animeId }));
          bundle.animeCompanies = bundle.animeCompanies.map((relation) => ({ ...relation, animeId }));
          bundle.staff = bundle.staff.map((relation) => ({ ...relation, animeId }));
          const statements = buildKitsuEntityStatements(bundle);
          if (statements.length === 0) {
            return Response.json({
              ok: true,
              kitsuId,
              counts: { characters: 0, voiceActors: 0, people: 0, studios: 0, companies: 0, staff: 0 },
              warnings: bundle.warnings,
            });
          }

          // Envia todas as relações em um único batch transacional HTTP.
          // Executar tx.execute() em loop gera uma subrequest por entidade e
          // ultrapassa o limite de 50 subrequests do Workers Free.
          await client.batch(statements, "write");

          return Response.json({
            ok: true,
            kitsuId,
            counts: {
              characters: bundle.characters.length,
              voiceActors: bundle.voiceActors.length,
              people: bundle.people.length,
              studios: bundle.studios.length,
              companies: bundle.companies.length,
              staff: bundle.staff.length,
            },
            warnings: bundle.warnings,
          });
        } catch (error) {
          if (error instanceof CrossSiteRequestError) {
            return Response.json({ error: "Origem cruzada não permitida." }, { status: error.status });
          }
          if (error instanceof AdminGuardError) {
            return Response.json({ error: error.message }, { status: error.status });
          }
          console.error("[api/admin/kitsu-entities] Erro:", error);
          return Response.json({
            error: sanitizeKitsuErrorMessage(error) || "Falha ao importar entidades do Kitsu.",
          }, { status: 500 });
        }
      },
    },
  },
});

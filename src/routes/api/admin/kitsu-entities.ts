import { createFileRoute } from "@tanstack/react-router";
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
          if (!Number.isSafeInteger(kitsuId) || kitsuId <= 0 || !animeId || animeId.length > 200) {
            return Response.json({ error: "ID Kitsu ou ID canônico do anime inválido." }, { status: 400 });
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

          const tx = await client.transaction("write");
          try {
            for (const statement of statements) {
              await tx.execute(statement);
            }
            await tx.commit();
          } catch (error) {
            try { await tx.rollback(); } catch { /* preserve original error */ }
            throw error;
          }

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

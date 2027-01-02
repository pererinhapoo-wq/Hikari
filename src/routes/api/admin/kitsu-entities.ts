import { createFileRoute } from "@tanstack/react-router";
import { getHikariAdminSql } from "@/lib/hikari-admin-db.server";
import { assertSameSiteRequest, CrossSiteRequestError } from "@/lib/auth/isolation.server";
import { requireAdminUser, AdminGuardError } from "@/lib/auth/admin-guard";
import { KitsuApiClient, sanitizeKitsuErrorMessage } from "@/lib/kitsu-import/kitsu-client.server";
import {
  getOrFetchKitsuEntityBundle,
  KitsuApiGateBusyError,
  KitsuAnimeNotFoundError,
  KitsuIncompleteRelationsError,
} from "@/lib/kitsu-import/kitsu-entity-cache.server";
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
          // O catálogo legado também possui IDs canônicos numéricos (ex.: "21366"),
          // além de UUIDs e IDs prefixados. A confirmação no PostgreSQL abaixo é
          // a validação autoritativa; não restringir o formato a UUID.
          const isValidAnimeId = animeId.length > 0 && animeId.length <= 255 && !/[\\u0000-\\u001f\\u007f]/.test(animeId);
          if (!Number.isSafeInteger(kitsuId) || kitsuId <= 0 || !isValidAnimeId) {
            return Response.json({
              error: "Informe um Kitsu ID válido e o ID canônico do anime no Hikari Admin.",
              code: "INVALID_HIKARI_ANIME_ID",
            }, { status: 400 });
          }

          // O ID canônico precisa existir no PostgreSQL Admin e pertencer ao Kitsu ID informado.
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

          // Cache persistente no PostgreSQL Admin. O gate global evita rajadas
          // de imports simultâneos em diferentes instâncias do Cloudflare Worker.
          const { payload, cacheHit } = await getOrFetchKitsuEntityBundle(kitsuId, async () => {
            const kitsu = new KitsuApiClient();
            // Sequencial para respeitar o intervalo do cliente e não abrir quatro
            // rajadas paralelas contra a API externa.
            const anime = await kitsu.fetchAnimeById(kitsuId);
            if (!anime.item) throw new KitsuAnimeNotFoundError();

            const characters = await kitsu.fetchAnimeCharacters(kitsuId);
            const staff = await kitsu.fetchAnimeStaff(kitsuId);
            const productions = await kitsu.fetchAnimeProductions(kitsuId);
            const relations = [
              ["personagens/dubladores", characters],
              ["equipe técnica", staff],
              ["estúdios/produtoras", productions],
            ] as const;
            const incomplete = relations
              .filter(([, result]) => result.truncated || result.incompleteResponse || result.maxPagesReachedWithoutEndConfirmation)
              .map(([label]) => label);
            if (incomplete.length > 0) throw new KitsuIncompleteRelationsError(incomplete);

            return { anime, characters, staff, productions };
          });

          const anime = payload.anime as Awaited<ReturnType<KitsuApiClient["fetchAnimeById"]>>;
          const characters = payload.characters as Awaited<ReturnType<KitsuApiClient["fetchAnimeCharacters"]>>;
          const staff = payload.staff as Awaited<ReturnType<KitsuApiClient["fetchAnimeStaff"]>>;
          const productions = payload.productions as Awaited<ReturnType<KitsuApiClient["fetchAnimeProductions"]>>;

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
          // Todas as relações apontam para o UUID efetivamente salvo no Admin.
          bundle.animeCharacters = bundle.animeCharacters.map((relation) => ({ ...relation, animeId }));
          bundle.voiceActors = bundle.voiceActors.map((relation) => ({ ...relation, animeId }));
          bundle.animeStudios = bundle.animeStudios.map((relation) => ({ ...relation, animeId }));
          bundle.animeCompanies = bundle.animeCompanies.map((relation) => ({ ...relation, animeId }));
          bundle.staff = bundle.staff.map((relation) => ({ ...relation, animeId }));
          const statements = buildKitsuEntityStatements(bundle);
          if (statements.length > 0) {
            // Um único batch transacional evita subrequests por entidade no Workers Free.
            await client.batch(statements, "write");
          }

          return Response.json({
            ok: true,
            kitsuId,
            cache: cacheHit ? "hit" : "miss",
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
          if (error instanceof KitsuApiGateBusyError) {
            return Response.json({ error: error.message, code: "KITSU_IMPORT_BUSY" }, { status: 503 });
          }
          if (error instanceof KitsuAnimeNotFoundError) {
            return Response.json({ error: error.message }, { status: 404 });
          }
          if (error instanceof KitsuIncompleteRelationsError) {
            return Response.json({ error: error.message, incomplete: error.incomplete }, { status: 502 });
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

import { createFileRoute } from "@tanstack/react-router";
import { assertSameSiteRequest, CrossSiteRequestError } from "@/lib/auth/isolation.server";
import { requireAdminUser, AdminGuardError } from "@/lib/auth/admin-guard";
import { getTursoEntitiesClient, readTursoEntitiesConfig, pingTursoEntities } from "@/lib/turso-entities";
import { inspectTursoEntitiesSchema } from "@/lib/turso-entities-schema.server";

export const Route = createFileRoute("/api/admin/turso-entities-health")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        try {
          assertSameSiteRequest();
          await requireAdminUser(request);

          const config = readTursoEntitiesConfig();
          if (!config.configured) {
            return Response.json({
              ok: false,
              configured: false,
              reason: config.reason,
              connected: false,
              schemaReady: false,
            }, { status: 503 });
          }

          const client = getTursoEntitiesClient();
          if (!client) {
            return Response.json({
              ok: false,
              configured: true,
              connected: false,
              schemaReady: false,
              reason: "client_unavailable",
            }, { status: 503 });
          }

          const ping = await pingTursoEntities({ clientOverride: client });
          if (!ping.ok) {
            return Response.json({
              ok: false,
              configured: true,
              connected: false,
              schemaReady: false,
              reason: "connection_error",
            }, { status: 503 });
          }

          const schema = await inspectTursoEntitiesSchema({ clientOverride: client });
          return Response.json({
            ok: schema.schemaReady,
            configured: true,
            connected: true,
            schemaReady: schema.schemaReady,
            schemaVersion: schema.currentVersion,
            tables: schema.tables,
            missingTables: schema.missingTables,
          }, { status: schema.schemaReady ? 200 : 503 });
        } catch (error) {
          if (error instanceof CrossSiteRequestError) {
            return Response.json({ error: "Origem cruzada não permitida." }, { status: error.status });
          }
          if (error instanceof AdminGuardError) {
            return Response.json({ error: error.message }, { status: error.status });
          }
          console.error("[api/admin/turso-entities-health] Falha na verificação:", error);
          return Response.json({
            ok: false,
            configured: true,
            connected: false,
            schemaReady: false,
            reason: "health_check_failed",
          }, { status: 503 });
        }
      },
    },
  },
});

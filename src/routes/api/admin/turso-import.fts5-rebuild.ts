import { createFileRoute } from "@tanstack/react-router";
import { Fts5RebuildRequestSchema } from "@/lib/turso-four-db-upload";
import { runCatalogFts5Rebuild } from "@/lib/turso-four-db-upload.server";
import {
  guardAdminTursoRoute,
  jsonNoStore,
  readAndValidateJson,
} from "@/lib/turso-four-db-route-helpers.server";

const MAX_FTS_REBUILD_BYTES = 64 * 1024;

export const Route = createFileRoute("/api/admin/turso-import/fts5-rebuild")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const denied = await guardAdminTursoRoute(request);
        if (denied) return denied;

        const parsed = await readAndValidateJson(
          request,
          Fts5RebuildRequestSchema,
          MAX_FTS_REBUILD_BYTES,
        );
        if (!parsed.ok) return parsed.response;

        const result = await runCatalogFts5Rebuild(parsed.data);
        return jsonNoStore(result, result.ok ? 200 : 500);
      },
    },
  },
});

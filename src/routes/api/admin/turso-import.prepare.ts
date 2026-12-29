import { createFileRoute } from "@tanstack/react-router";
import { guardAdminTursoRoute, jsonNoStore, readAndValidateJson } from "@/lib/turso-four-db-route-helpers.server";
import { PrepareGenerationRequestSchema } from "@/lib/turso-four-db-upload";
import { runFourDbPrepareGeneration } from "@/lib/turso-four-db-upload.server";

const MAX_PREPARE_BODY_BYTES = 2 * 1024 * 1024;

export const Route = createFileRoute("/api/admin/turso-import/prepare")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const denied = await guardAdminTursoRoute(request);
        if (denied) return denied;

        const parsed = await readAndValidateJson(
          request,
          PrepareGenerationRequestSchema,
          MAX_PREPARE_BODY_BYTES,
        );
        if (!parsed.ok) return parsed.response;

        const result = await runFourDbPrepareGeneration(parsed.data);
        return jsonNoStore(result, result.ok ? 200 : 409);
      },
    },
  },
});

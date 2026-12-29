import { createFileRoute } from "@tanstack/react-router";
import { guardAdminTursoRoute, jsonNoStore, readAndValidateJson } from "@/lib/turso-four-db-route-helpers.server";
import { RollbackGenerationRequestSchema } from "@/lib/turso-four-db-upload";
import { runFourDbRollbackGeneration } from "@/lib/turso-four-db-upload.server";

const MAX_ROLLBACK_BODY_BYTES = 64 * 1024;

export const Route = createFileRoute("/api/admin/turso-import/rollback")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const denied = await guardAdminTursoRoute(request);
        if (denied) return denied;

        const parsed = await readAndValidateJson(
          request,
          RollbackGenerationRequestSchema,
          MAX_ROLLBACK_BODY_BYTES,
        );
        if (!parsed.ok) return parsed.response;

        const result = await runFourDbRollbackGeneration(parsed.data);
        return jsonNoStore(result, result.ok ? 200 : 409);
      },
    },
  },
});

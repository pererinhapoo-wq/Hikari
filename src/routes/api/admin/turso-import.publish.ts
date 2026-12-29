import { createFileRoute } from "@tanstack/react-router";
import { guardAdminTursoRoute, jsonNoStore, readAndValidateJson } from "@/lib/turso-four-db-route-helpers.server";
import { PublishGenerationRequestSchema } from "@/lib/turso-four-db-upload";
import { runFourDbPublishGeneration } from "@/lib/turso-four-db-upload.server";

const MAX_PUBLISH_BODY_BYTES = 512 * 1024;

export const Route = createFileRoute("/api/admin/turso-import/publish")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const denied = await guardAdminTursoRoute(request);
        if (denied) return denied;

        const parsed = await readAndValidateJson(
          request,
          PublishGenerationRequestSchema,
          MAX_PUBLISH_BODY_BYTES,
        );
        if (!parsed.ok) return parsed.response;

        const result = await runFourDbPublishGeneration(parsed.data);
        return jsonNoStore(result, result.ok ? 200 : 409);
      },
    },
  },
});

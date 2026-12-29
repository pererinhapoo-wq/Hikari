import { createFileRoute } from "@tanstack/react-router";
import { guardAdminTursoRoute, jsonNoStore, readAndValidateJson } from "@/lib/turso-four-db-route-helpers.server";
import { BatchUploadRequestSchema } from "@/lib/turso-four-db-upload";
import { runFourDbStageBatch } from "@/lib/turso-four-db-upload.server";

const MAX_BATCH_BODY_BYTES = 512 * 1024;

export const Route = createFileRoute("/api/admin/turso-import/batch")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const denied = await guardAdminTursoRoute(request);
        if (denied) return denied;

        const parsed = await readAndValidateJson(
          request,
          BatchUploadRequestSchema,
          MAX_BATCH_BODY_BYTES,
        );
        if (!parsed.ok) return parsed.response;

        const result = await runFourDbStageBatch(parsed.data);
        if (result.ok) {
          return jsonNoStore(result, 200);
        }
        const status =
          result.classification === "transient"
            ? 429
            : result.classification === "ambiguous"
              ? 503
              : result.error?.includes("Conflito de idempotência")
                ? 409
                : 400;
        return jsonNoStore(result, status);
      },
    },
  },
});

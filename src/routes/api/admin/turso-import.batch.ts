import { createFileRoute } from "@tanstack/react-router";
import { BatchUploadRequestSchema } from "@/lib/turso-four-db-upload";
import { runFourDbBatchUpload } from "@/lib/turso-four-db-upload.server";
import {
  guardAdminTursoRoute,
  jsonNoStore,
  readAndValidateJson,
} from "@/lib/turso-four-db-route-helpers.server";

const MAX_BATCH_REQUEST_BYTES = 512 * 1024; // 512 KiB envelope cap

export const Route = createFileRoute("/api/admin/turso-import/batch")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const denied = await guardAdminTursoRoute(request);
        if (denied) return denied;

        const parsed = await readAndValidateJson(
          request,
          BatchUploadRequestSchema,
          MAX_BATCH_REQUEST_BYTES,
        );
        if (!parsed.ok) return parsed.response;

        const result = await runFourDbBatchUpload(parsed.data);
        if (result.ok) return jsonNoStore(result, 200);

        const status =
          result.classification === "transient"
            ? 429
            : result.classification === "ambiguous"
              ? 503
              : 400;
        return jsonNoStore(result, status);
      },
    },
  },
});

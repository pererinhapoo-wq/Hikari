import { createFileRoute } from "@tanstack/react-router";
import { ReconcileBatchRequestSchema } from "@/lib/turso-four-db-upload";
import { runFourDbReconcileBatch } from "@/lib/turso-four-db-upload.server";
import {
  guardAdminTursoRoute,
  jsonNoStore,
  readAndValidateJson,
} from "@/lib/turso-four-db-route-helpers.server";

const MAX_RECONCILE_BYTES = 512 * 1024; // 512 KiB envelope cap

export const Route = createFileRoute("/api/admin/turso-import/reconcile")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const denied = await guardAdminTursoRoute(request);
        if (denied) return denied;

        const parsed = await readAndValidateJson(
          request,
          ReconcileBatchRequestSchema,
          MAX_RECONCILE_BYTES,
        );
        if (!parsed.ok) return parsed.response;

        const result = await runFourDbReconcileBatch(parsed.data);
        return jsonNoStore(result, result.ok ? 200 : 503);
      },
    },
  },
});

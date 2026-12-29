import { createFileRoute } from "@tanstack/react-router";
import { ResetRequestSchema } from "@/lib/turso-four-db-upload";
import { runFourDbReset } from "@/lib/turso-four-db-upload.server";
import {
  guardAdminTursoRoute,
  jsonNoStore,
  readAndValidateJson,
} from "@/lib/turso-four-db-route-helpers.server";

const MAX_RESET_BYTES = 1 * 1024 * 1024; // 1 MiB

export const Route = createFileRoute("/api/admin/turso-import/reset")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const denied = await guardAdminTursoRoute(request);
        if (denied) return denied;

        const parsed = await readAndValidateJson(
          request,
          ResetRequestSchema,
          MAX_RESET_BYTES,
        );
        if (!parsed.ok) return parsed.response;

        const result = await runFourDbReset(parsed.data);
        return jsonNoStore(result, result.ok ? 200 : 409);
      },
    },
  },
});

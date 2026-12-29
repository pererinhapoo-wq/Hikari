import { createFileRoute } from "@tanstack/react-router";
import { VerifyRequestSchema } from "@/lib/turso-four-db-upload";
import { runFourDbVerification } from "@/lib/turso-four-db-upload.server";
import {
  guardAdminTursoRoute,
  jsonNoStore,
  readAndValidateJson,
} from "@/lib/turso-four-db-route-helpers.server";

const MAX_VERIFY_BYTES = 2 * 1024 * 1024; // 2 MiB

export const Route = createFileRoute("/api/admin/turso-import/verify")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const denied = await guardAdminTursoRoute(request);
        if (denied) return denied;

        const parsed = await readAndValidateJson(
          request,
          VerifyRequestSchema,
          MAX_VERIFY_BYTES,
        );
        if (!parsed.ok) return parsed.response;

        const result = await runFourDbVerification(parsed.data);
        return jsonNoStore(result, result.verified ? 200 : 409);
      },
    },
  },
});

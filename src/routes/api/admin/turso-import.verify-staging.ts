import { createFileRoute } from "@tanstack/react-router";
import { guardAdminTursoRoute, jsonNoStore, readAndValidateJson } from "@/lib/turso-four-db-route-helpers.server";
import { VerifyStagingRequestSchema } from "@/lib/turso-four-db-upload";
import { runFourDbVerifyStaging } from "@/lib/turso-four-db-upload.server";

const MAX_VERIFY_STAGING_BODY_BYTES = 512 * 1024;

export const Route = createFileRoute("/api/admin/turso-import/verify-staging")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const denied = await guardAdminTursoRoute(request);
        if (denied) return denied;

        const parsed = await readAndValidateJson(
          request,
          VerifyStagingRequestSchema,
          MAX_VERIFY_STAGING_BODY_BYTES,
        );
        if (!parsed.ok) return parsed.response;

        const result = await runFourDbVerifyStaging(parsed.data);
        return jsonNoStore(result, result.ok ? 200 : 409);
      },
    },
  },
});

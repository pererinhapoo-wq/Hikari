import { createFileRoute } from "@tanstack/react-router";
import { SchemaCheckRequestSchema } from "@/lib/turso-four-db-upload";
import { runFourDbSchemaCheck } from "@/lib/turso-four-db-upload.server";
import {
  guardAdminTursoRoute,
  jsonNoStore,
  readAndValidateJson,
} from "@/lib/turso-four-db-route-helpers.server";

const MAX_SCHEMA_CHECK_BYTES = 2 * 1024 * 1024; // 2 MiB

export const Route = createFileRoute("/api/admin/turso-import/schema-check")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const denied = await guardAdminTursoRoute(request);
        if (denied) return denied;

        const parsed = await readAndValidateJson(
          request,
          SchemaCheckRequestSchema,
          MAX_SCHEMA_CHECK_BYTES,
        );
        if (!parsed.ok) return parsed.response;

        const result = await runFourDbSchemaCheck(parsed.data);
        return jsonNoStore(result, result.ok ? 200 : 409);
      },
    },
  },
});

import { createFileRoute } from "@tanstack/react-router";
import { runFourDbPreflight } from "@/lib/turso-four-db-upload.server";
import {
  guardAdminTursoRoute,
  jsonNoStore,
} from "@/lib/turso-four-db-route-helpers.server";

async function handlePreflight(request: Request): Promise<Response> {
  const denied = await guardAdminTursoRoute(request);
  if (denied) return denied;

  const result = await runFourDbPreflight();
  return jsonNoStore(result, result.ok ? 200 : 503);
}

export const Route = createFileRoute("/api/admin/turso-import/preflight")({
  server: {
    handlers: {
      GET: ({ request }) => handlePreflight(request),
      POST: ({ request }) => handlePreflight(request),
    },
  },
});

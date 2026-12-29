import { createFileRoute } from "@tanstack/react-router";
import { guardAdminTursoRoute, jsonNoStore } from "@/lib/turso-four-db-route-helpers.server";

/**
 * Destructive direct reset is permanently disabled.
 * Use the safe generation-staging flow instead:
 *   /prepare -> /batch (staging) -> /verify-staging -> /publish (with backup + rollback)
 */
export const Route = createFileRoute("/api/admin/turso-import/reset")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const denied = await guardAdminTursoRoute(request);
        if (denied) return denied;

        return jsonNoStore(
          {
            ok: false,
            error:
              "Reset destrutivo direto foi desativado por segurança. Use o fluxo de staging por geração (/prepare → /batch → /verify-staging → /publish).",
          },
          410,
        );
      },
    },
  },
});

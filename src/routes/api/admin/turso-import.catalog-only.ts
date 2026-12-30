import { createFileRoute } from "@tanstack/react-router";
import { jsonNoStore } from "@/lib/turso-four-db-route-helpers.server";

/**
 * Permanently disabled: hikari-catalog-principal-2 exhausted its read quota.
 * Keep the endpoint as a tombstone so old Admin clients fail safely without
 * attempting to resolve credentials or opening a Turso connection.
 */
export const Route = createFileRoute("/api/admin/turso-import/catalog-only")({
  server: {
    handlers: {
      POST: async () =>
        jsonNoStore(
          {
            ok: false,
            code: "CATALOG_PRINCIPAL_2_DISABLED",
            message:
              "O catálogo principal 2 foi desativado e não pode mais receber operações. Use a nova arquitetura Neon + Turso após a configuração.",
          },
          410,
        ),
    },
  },
});

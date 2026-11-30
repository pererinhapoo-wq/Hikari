import { createFileRoute } from "@tanstack/react-router";
import {
  handleTursoCatalogGet,
  handleTursoCatalogPost,
} from "@/lib/turso-sync.server";

export const Route = createFileRoute("/api/admin/turso-catalog")({
  server: {
    handlers: {
      GET: async ({ request }) => handleTursoCatalogGet(request),
      POST: async ({ request }) => handleTursoCatalogPost(request),
    },
  },
});

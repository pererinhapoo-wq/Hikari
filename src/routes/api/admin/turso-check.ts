import { createFileRoute } from "@tanstack/react-router";
import {
  handleTursoCheckMethodNotAllowed,
  handleTursoCheckPost,
} from "@/lib/turso-check-temp.server";

export const Route = createFileRoute("/api/admin/turso-check")({
  server: {
    handlers: {
      GET: async () => handleTursoCheckMethodNotAllowed(),
      POST: async ({ request }) => handleTursoCheckPost(request),
    },
  },
});

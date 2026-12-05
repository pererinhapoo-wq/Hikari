import { createFileRoute } from "@tanstack/react-router";
import { executeProfileFollowHttpRequest } from "@/lib/profile-follow-http.server";

export const Route = createFileRoute("/api/profile/follow")({
  server: {
    handlers: {
      POST: async ({ request }) => executeProfileFollowHttpRequest(request),
    },
  },
});

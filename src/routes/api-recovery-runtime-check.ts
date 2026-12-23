import { createFileRoute } from "@tanstack/react-router";

// Temporary recovery-only runtime probe; remove before production merge.
export const Route = createFileRoute("/api-recovery-runtime-check")({
  server: {
    handlers: {
      GET: () =>
        new Response(
          JSON.stringify({ ok: true, runtime: "worker" }),
          {
            status: 200,
            headers: {
              "Content-Type": "application/json; charset=utf-8",
              "Cache-Control": "no-store",
            },
          },
        ),
    },
  },
});

import { createFileRoute } from "@tanstack/react-router";

// Temporary recovery-only runtime probe; remove before production merge.
const PROBE_VALUE = "hikari-cloudflare-runtime-ok";

export const Route = createFileRoute("/api-recovery-runtime-check")({
  server: {
    handlers: {
      GET: () => {
        const probe =
          typeof process !== "undefined"
            ? process.env.HIKARI_RECOVERY_PROBE
            : undefined;

        if (probe !== PROBE_VALUE) {
          return Response.json(
            { ok: false, runtime: "worker", envVisible: false },
            { status: 500, headers: { "Cache-Control": "no-store" } },
          );
        }

        return Response.json(
          { ok: true, runtime: "worker", envVisible: true },
          { headers: { "Cache-Control": "no-store" } },
        );
      },
    },
  },
});

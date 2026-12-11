import { createFileRoute } from "@tanstack/react-router";
import {
  evaluateVisitorTrustStatus,
  type EvaluateVisitorTrustDeps,
} from "@/lib/security/visitor-gate.server";

const PRIVATE_NO_STORE_HEADERS: Record<string, string> = {
  "Cache-Control": "private, no-cache, no-store, must-revalidate",
  "CDN-Cache-Control": "private, no-store",
  Pragma: "no-cache",
  Vary: "Accept-Encoding",
};

export async function handleTrustStatusGet(
  request: Request,
  deps?: EvaluateVisitorTrustDeps,
): Promise<Response> {
  const result = await evaluateVisitorTrustStatus(request, deps);
  return Response.json(result, {
    status: 200,
    headers: PRIVATE_NO_STORE_HEADERS,
  });
}

export const Route = createFileRoute("/api/trust/status")({
  server: {
    handlers: {
      GET: ({ request }) => handleTrustStatusGet(request),
    },
  },
});

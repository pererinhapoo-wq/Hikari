import { createFileRoute } from "@tanstack/react-router";
import { verifyAdminRequest } from "@/lib/auth/admin.server";
import {
  assertSameSiteRequest,
  CrossSiteRequestError,
} from "@/lib/auth/isolation.server";
import { verifyTursoCatalogPrimaryReadiness } from "@/lib/turso-catalog-config";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, private",
  Pragma: "no-cache",
  "X-Content-Type-Options": "nosniff",
} as const;

function jsonNoStore(body: Record<string, unknown>, status = 200): Response {
  return Response.json(body, { status, headers: NO_STORE_HEADERS });
}

async function handleGet(request: Request): Promise<Response> {
  try {
    assertSameSiteRequest();
    await verifyAdminRequest(request);
  } catch (error) {
    if (error instanceof CrossSiteRequestError) {
      return jsonNoStore({ ok: false, error: "Origem cruzada não permitida." }, error.status);
    }
    const status =
      error && typeof error === "object" && "status" in error &&
      typeof (error as { status?: unknown }).status === "number"
        ? (error as { status: number }).status
        : 403;
    return jsonNoStore({ ok: false, error: "Acesso administrativo não autorizado." }, status);
  }

  try {
    const result = await verifyTursoCatalogPrimaryReadiness({
      bypassCache: true,
      timeoutMs: 8_000,
    });

    return jsonNoStore({
      ok: result.ready,
      configured: result.configured,
      reachable: result.reachable,
      schemaValid: result.schemaValid,
      schemaVersion: result.schemaVersion,
      expectedVersion: result.expectedVersion,
      missingTables: result.missingTables,
      missingIndexes: result.missingIndexes,
      missingSearchTables: result.missingSearchTables,
      missingTriggers: result.missingTriggers,
      pendingMigrations: result.pendingMigrations.map(({ version, name }) => ({
        version,
        name,
      })),
      errorCode: result.errorCode ?? null,
      errorMessage: result.errorMessage ?? null,
      checkedAt: new Date(result.checkedAt).toISOString(),
    }, result.ready ? 200 : 503);
  } catch {
    return jsonNoStore({
      ok: false,
      configured: false,
      reachable: false,
      schemaValid: false,
      errorCode: "READINESS_CHECK_FAILED",
      errorMessage: "Não foi possível concluir a verificação do hikari-catalog.",
    }, 503);
  }
}

export const Route = createFileRoute("/api/admin/turso-catalog-primary-health")({
  server: {
    handlers: {
      GET: async ({ request }) => handleGet(request),
    },
  },
});

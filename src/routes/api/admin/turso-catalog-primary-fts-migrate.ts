import { createFileRoute } from "@tanstack/react-router";
import { verifyAdminRequest } from "@/lib/auth/admin.server";
import {
  assertSameSiteRequest,
  CrossSiteRequestError,
} from "@/lib/auth/isolation.server";
import {
  ensureTursoCatalogSchema,
  inspectTursoCatalogSchema,
} from "@/lib/turso-schema.server";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, private",
  Pragma: "no-cache",
  "X-Content-Type-Options": "nosniff",
} as const;

function jsonNoStore(body: Record<string, unknown>, status = 200): Response {
  return Response.json(body, { status, headers: NO_STORE_HEADERS });
}

async function handlePost(request: Request): Promise<Response> {
  try {
    assertSameSiteRequest();
    await verifyAdminRequest(request);
  } catch (error) {
    if (error instanceof CrossSiteRequestError) {
      return jsonNoStore(
        { ok: false, error: "Origem cruzada não permitida." },
        error.status,
      );
    }
    const status =
      error &&
      typeof error === "object" &&
      "status" in error &&
      typeof (error as { status?: unknown }).status === "number"
        ? (error as { status: number }).status
        : 403;
    return jsonNoStore(
      { ok: false, error: "Acesso administrativo não autorizado." },
      status,
    );
  }

  try {
    // Aplica exclusivamente as migrations FTS5 v4 e v5 no banco principal.
    // A versão legada v6 e os registros do catálogo não são alterados.
    const migration = await ensureTursoCatalogSchema({
      catalogPrimary: true,
      maxVersion: 5,
      timeoutMs: 20_000,
    });

    const schema = await inspectTursoCatalogSchema({
      catalogPrimary: true,
      timeoutMs: 20_000,
    });

    const ok =
      schema.schemaValid &&
      schema.missingSearchTables.length === 0 &&
      schema.missingTriggers.length === 0;

    return jsonNoStore(
      {
        ok,
        appliedVersions: migration.appliedVersions,
        currentVersion: schema.currentVersion,
        expectedVersion: schema.expectedVersion,
        missingSearchTables: schema.missingSearchTables,
        missingTriggers: schema.missingTriggers,
        pendingMigrations: schema.pendingMigrations.map(({ version, name }) => ({
          version,
          name,
        })),
        message: ok
          ? "Migrações FTS5 aplicadas e schema validado."
          : "Migrações executadas, mas o schema ainda apresenta pendências.",
        checkedAt: new Date().toISOString(),
      },
      ok ? 200 : 503,
    );
  } catch {
    return jsonNoStore(
      {
        ok: false,
        errorCode: "TURSO_MIGRATION_FAILED",
        error:
          "Não foi possível aplicar as migrações FTS5 no hikari-catalog. Nenhum detalhe de conexão foi exposto.",
      },
      503,
    );
  }
}

export const Route = createFileRoute(
  "/api/admin/turso-catalog-primary-fts-migrate",
)({
  server: {
    handlers: {
      POST: async ({ request }) => handlePost(request),
    },
  },
});

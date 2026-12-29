import { createFileRoute } from "@tanstack/react-router";
import { assertSameSiteRequest, CrossSiteRequestError } from "@/lib/auth/isolation.server";
import { requireAdminUser, AdminGuardError } from "@/lib/auth/admin-guard";
import {
  requireTursoCatalogPrimaryClient,
  requireTursoEpisodesClient,
  requireTursoPublicReadClient,
} from "@/lib/turso-catalog";
import { requireTursoEntitiesClient } from "@/lib/turso-entities";

const TARGETS = [
  { key: "catalog", name: "hikari-catalog", getClient: requireTursoCatalogPrimaryClient },
  { key: "entities", name: "hikari-entities", getClient: requireTursoEntitiesClient },
  { key: "episodes", name: "hikari-episodes", getClient: requireTursoEpisodesClient },
  { key: "public-read", name: "hikari-public-read", getClient: requireTursoPublicReadClient },
] as const;

export async function handleTursoImportPreflight(request: Request): Promise<Response> {
  try {
    assertSameSiteRequest();
    await requireAdminUser(request);

    const results = await Promise.all(TARGETS.map(async (target) => {
      const client = target.getClient();
      try {
        const [ping, schema] = await Promise.all([
          client.execute("SELECT 1 AS ok"),
          client.execute(
            "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
          ),
        ]);
        return {
          key: target.key,
          database: target.name,
          connected: Number(ping.rows[0]?.ok) === 1,
          objects: schema.rows.map((row) => ({
            type: String(row.type ?? ""),
            name: String(row.name ?? ""),
            table: String(row.tbl_name ?? ""),
            sql: row.sql == null ? null : String(row.sql),
          })),
        };
      } finally {
        // Shared cached clients are intentionally kept open by the application.
      }
    }));

    return Response.json({ ok: results.every((item) => item.connected), targets: results }, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    if (error instanceof CrossSiteRequestError) {
      return Response.json({ error: "Origem cruzada não permitida." }, { status: error.status });
    }
    if (error instanceof AdminGuardError) {
      return Response.json({ error: error.message }, { status: error.status });
    }
    console.error("[api/admin/turso-import/preflight]", error);
    return Response.json({ error: "Não foi possível conferir os quatro destinos Turso." }, { status: 500 });
  }
}

export const Route = createFileRoute("/api/admin/turso-import/preflight")({
  server: {
    handlers: {
      POST: ({ request }) => handleTursoImportPreflight(request),
    },
  },
});

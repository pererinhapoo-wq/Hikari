import { createFileRoute } from "@tanstack/react-router";
import { assertSameSiteRequest, CrossSiteRequestError } from "@/lib/auth/isolation.server";
import { AdminAuthError, verifyAdminRequest } from "@/lib/auth/admin.server";
import {
  auditVercelBlobOrphans,
  type BlobAuditOptions,
  type BlobOrphanAuditReport,
} from "@/lib/storage/blob-cleanup.server";

export interface AdminBlobAuditDeps {
  assertSameSite?: () => void;
  verifyAdmin?: (request: Request) => Promise<{ id: string; email: string }>;
  runAudit?: (options?: BlobAuditOptions) => Promise<BlobOrphanAuditReport>;
}

/**
 * Endpoint administrativo estritamente SOMENTE LEITURA para auditoria do Vercel Blob.
 * Nunca executa `del()` ou exclusão em massa.
 */
export async function handleGetAdminBlobAudit(
  request: Request,
  deps: AdminBlobAuditDeps = {},
): Promise<Response> {
  try {
    const checkSameSite = deps.assertSameSite ?? assertSameSiteRequest;
    checkSameSite();

    const checkAdmin = deps.verifyAdmin ?? verifyAdminRequest;
    try {
      await checkAdmin(request);
    } catch (err) {
      const status =
        err instanceof AdminAuthError || (err && typeof err === "object" && "status" in err)
          ? Number((err as { status: number }).status)
          : 403;
      const message = err instanceof Error ? err.message : "Acesso não autorizado.";
      return Response.json({ error: message }, { status: status === 401 ? 401 : 403 });
    }

    const url = new URL(request.url);
    const prefix = (url.searchParams.get("prefix") || "hikari/").trim();
    const limitParam = parseInt(url.searchParams.get("limit") || "2000", 10);
    const maxObjects = Number.isFinite(limitParam) && limitParam > 0 ? limitParam : 2000;
    const includeEntries = url.searchParams.get("entries") !== "false";

    const runAudit = deps.runAudit ?? auditVercelBlobOrphans;
    const report = await runAudit({
      prefix: prefix.startsWith("hikari/") ? prefix : "hikari/",
      maxObjects,
      includeEntries,
    });

    return Response.json(report, {
      status: report.configured ? (report.ok ? 200 : 502) : 503,
      headers: {
        "Cache-Control": "private, no-cache, no-store, must-revalidate",
      },
    });
  } catch (err) {
    if (err instanceof CrossSiteRequestError) {
      return Response.json({ error: "Origem cruzada não permitida." }, { status: 403 });
    }
    console.error("[api/admin/blob-audit] Erro na auditoria somente leitura:", err);
    return Response.json(
      { error: "Erro interno ao executar auditoria do Vercel Blob." },
      { status: 500 },
    );
  }
}

export const Route = createFileRoute("/api/admin/blob-audit")({
  server: {
    handlers: {
      GET: ({ request }) => handleGetAdminBlobAudit(request),
    },
  },
});

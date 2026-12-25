import { createFileRoute } from "@tanstack/react-router";
import { getSql, LegacyCoreDisabledError } from "@/lib/db";
import { assertSameSiteRequest, CrossSiteRequestError } from "@/lib/auth/isolation.server";
import { resolveApiUser, type ApiUser } from "@/lib/auth/api-session";
import { isAuthorizedAdminAccount } from "@/lib/auth/admin-guard";
import {
  deleteUnreferencedBlobsSafely,
  doesBlobBelongToActor,
  isManagedVercelBlobUrl,
  type BlobCleanupOptions,
  type BlobCleanupResult,
  type SqlExecutor,
} from "@/lib/storage/blob-cleanup.server";

export interface CleanupAbandonedDeps {
  assertSameSite?: () => void;
  getSql?: () => Promise<SqlExecutor>;
  resolveUser?: (request: Request, sql?: SqlExecutor) => Promise<ApiUser | null>;
  isAdmin?: (params: { userId: string; email?: string | null }) => Promise<boolean>;
  cleanupBlobs?: (
    urls: Array<string | null | undefined>,
    options?: BlobCleanupOptions,
  ) => Promise<BlobCleanupResult>;
}

const MAX_URLS_PER_REQUEST = 20;

export async function handlePostCleanupAbandoned(
  request: Request,
  deps: CleanupAbandonedDeps = {},
): Promise<Response> {
  try {
    const checkSameSite = deps.assertSameSite ?? assertSameSiteRequest;
    checkSameSite();

    const sql = deps.getSql ? await deps.getSql() : await getSql();
    const resolveUser =
      deps.resolveUser ??
      ((req, db) => resolveApiUser(req, db as Parameters<typeof resolveApiUser>[1]));
    const actor = await resolveUser(request, sql);

    if (!actor?.id) {
      return Response.json(
        { error: "Não autenticado. Faça login para gerenciar seus uploads." },
        { status: 401 },
      );
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: "JSON inválido." }, { status: 400 });
    }

    const rawUrls = (body as { urls?: unknown })?.urls;
    if (!Array.isArray(rawUrls)) {
      return Response.json(
        { error: "O campo 'urls' deve ser uma lista." },
        { status: 400 },
      );
    }

    const uniqueUrls = Array.from(
      new Set(
        rawUrls
          .filter((item): item is string => typeof item === "string")
          .map((item) => item.trim())
          .filter(Boolean),
      ),
    ).slice(0, MAX_URLS_PER_REQUEST);

    if (uniqueUrls.length === 0) {
      return Response.json({
        ok: true,
        deletedCount: 0,
        skippedCount: 0,
      });
    }

    const managedUrls = uniqueUrls.filter((u) => isManagedVercelBlobUrl(u));
    if (managedUrls.length === 0) {
      return Response.json({
        ok: true,
        deletedCount: 0,
        skippedCount: uniqueUrls.length,
      });
    }

    const checkAdmin =
      deps.isAdmin ??
      ((params) =>
        isAuthorizedAdminAccount({
          userId: params.userId,
          email: params.email,
        }));
    const isAdmin = await checkAdmin({
      userId: actor.id,
      email: actor.email,
    });

    for (const url of managedUrls) {
      if (!doesBlobBelongToActor(url, actor.id, isAdmin)) {
        return Response.json(
          { error: "Você não tem permissão para remover um ou mais uploads informados." },
          { status: 403 },
        );
      }
    }

    const cleanupFn = deps.cleanupBlobs ?? deleteUnreferencedBlobsSafely;
    const result = await cleanupFn(managedUrls, {
      sql,
      reason: "abandoned_session_upload",
    });

    return Response.json({
      ok: result.ok,
      aborted: result.aborted,
      deletedCount: result.deleted.length,
      skippedReferencedCount: result.skippedReferenced.length,
      skippedUnmanagedCount: uniqueUrls.length - managedUrls.length,
      skippedNoTokenCount: result.skippedNoToken.length,
    });
  } catch (err) {
    if (err instanceof CrossSiteRequestError) {
      return Response.json({ error: "Origem cruzada não permitida." }, { status: 403 });
    }
    console.error("[api/storage/cleanup-abandoned] Erro ao limpar uploads:", err);
    return Response.json(
      { error: "Erro interno ao processar limpeza de uploads." },
      { status: err instanceof LegacyCoreDisabledError ? 503 : 500 },
    );
  }
}

export const Route = createFileRoute("/api/storage/cleanup-abandoned")({
  server: {
    handlers: {
      POST: ({ request }) => handlePostCleanupAbandoned(request),
    },
  },
});

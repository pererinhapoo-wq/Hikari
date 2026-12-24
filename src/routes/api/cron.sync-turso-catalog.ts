import { timingSafeEqual } from "node:crypto";
import { createFileRoute } from "@tanstack/react-router";
import { isTursoPublicReadSplitEnabled } from "@/lib/turso-catalog-config";
import {
  emitTursoSyncLog,
  runTursoCatalogRecoverySync,
  sanitizeSyncError,
  type TursoCatalogRecoveryOptions,
  type TursoCatalogRecoveryResult,
} from "@/lib/turso-sync.server";

export interface CronSyncTursoDeps {
  verifyCronSecret?: (request: Request) => boolean;
  runRecoverySync?: (
    options?: TursoCatalogRecoveryOptions,
  ) => Promise<TursoCatalogRecoveryResult>;
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

export function verifyTursoSyncCronSecret(request: Request): boolean {
  const cronSecret = process.env.CRON_SECRET?.trim();
  const isProduction =
    process.env.NODE_ENV?.trim().toLowerCase() === "production" ||
    process.env.VERCEL_ENV?.trim().toLowerCase() === "production";

  if (!cronSecret) {
    return !isProduction;
  }

  const authHeader = request.headers.get("authorization");
  if (authHeader && authHeader.startsWith("Bearer ")) {
    const token = authHeader.slice("Bearer ".length).trim();
    if (token && timingSafeStringEqual(token, cronSecret)) {
      return true;
    }
  }

  const customHeader = request.headers.get("x-cron-secret")?.trim();
  if (customHeader && timingSafeStringEqual(customHeader, cronSecret)) {
    return true;
  }

  return false;
}

export const Route = createFileRoute("/api/cron/sync-turso-catalog")({
  server: {
    handlers: {
      GET: async ({ request }) => handleCronSyncTursoCatalog(request),
      POST: async ({ request }) => handleCronSyncTursoCatalog(request),
    },
  },
});

export async function handleCronSyncTursoCatalog(
  request: Request,
  deps?: CronSyncTursoDeps,
): Promise<Response> {
  const isAuthorized = (deps?.verifyCronSecret ?? verifyTursoSyncCronSecret)(
    request,
  );
  if (!isAuthorized) {
    return Response.json(
      { ok: false, error: "Unauthorized" },
      { status: 401, headers: { "Cache-Control": "no-store" } },
    );
  }

  const runRecovery = deps?.runRecoverySync ?? runTursoCatalogRecoverySync;

  try {
    const recovery = await runRecovery(
      isTursoPublicReadSplitEnabled()
        ? { syncOptions: { syncPublicReadProjections: true } }
        : undefined,
    );
    const status = recovery.ok
      ? 200
      : recovery.blocked && recovery.reason === "lock_already_held"
        ? 409
        : 503;

    return Response.json(
      {
        ok: recovery.ok,
        triggered: recovery.triggered,
        blocked: Boolean(recovery.blocked),
        reason: recovery.reason,
        neonQueried: recovery.neonQueried,
        pendingMarkerFound: recovery.pendingMarkerFound,
        ...(recovery.incompleteEntities
          ? { incompleteEntities: recovery.incompleteEntities }
          : {}),
        ...(recovery.result
          ? {
              sync: {
                ok: recovery.result.ok,
                blocked: recovery.result.blocked,
                reason: recovery.result.reason ?? null,
                batchesProcessed: recovery.result.batchesProcessed,
                inserted: recovery.result.inserted,
                updated: recovery.result.updated,
                deleted: recovery.result.deleted,
                hasMorePending: recovery.result.hasMorePending,
                changedAnimeIds: recovery.result.changedAnimeIds ?? [],
                cacheInvalidation: recovery.result.cacheInvalidation ?? null,
              },
            }
          : {}),
      },
      { status, headers: { "Cache-Control": "no-store" } },
    );
  } catch (err) {
    const safeError = sanitizeSyncError(err);
    emitTursoSyncLog("error", "turso_sync_cron_recovery_exception", {
      error: safeError,
    });
    return Response.json(
      {
        ok: false,
        triggered: false,
        reason: "unexpected_exception",
        error: safeError,
      },
      { status: 500, headers: { "Cache-Control": "no-store" } },
    );
  }
}

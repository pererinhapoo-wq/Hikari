import { createFileRoute } from "@tanstack/react-router";
import type { Sql } from "@/lib/db";
import { getOperationsSql } from "@/lib/operations-db";
import { getSocialSql } from "@/lib/social-db";
import { verifyCleanupCronSecret } from "@/routes/api/cron.cleanup-progress";
import {
  processSocialOutboxBatch,
  recoverStaleOutboxLocks,
  getSocialOutboxMetrics,
  sanitizeSocialErrorMessage,
} from "@/lib/social-outbox";

export interface SocialOutboxCronDeps {
  operationsSqlOverride?: Sql;
  socialSqlOverride?: Sql;
  verifyCronSecret?: (request: Request) => boolean;
}

function parseBoundedIntParam(
  raw: string | null,
  fallback: number,
  min: number,
  max: number,
): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(parsed, max));
}

export const Route = createFileRoute("/api/cron/social-outbox")({
  server: {
    handlers: {
      GET: async ({ request }) => handleSocialOutboxCron(request),
      POST: async ({ request }) => handleSocialOutboxCron(request),
    },
  },
});

export async function handleSocialOutboxCron(
  request: Request,
  deps?: SocialOutboxCronDeps,
): Promise<Response> {
  const verifySecret = deps?.verifyCronSecret ?? verifyCleanupCronSecret;
  if (!verifySecret(request)) {
    return new Response("Unauthorized", {
      status: 401,
      headers: {
        "Cache-Control": "no-store",
        "CDN-Cache-Control": "no-store",
      },
    });
  }

  const outboxBatchLimit = (() => {
    try {
      return parseBoundedIntParam(
        new URL(request.url).searchParams.get("outboxBatchLimit"),
        50,
        1,
        100,
      );
    } catch {
      return 50;
    }
  })();

  try {
    const operationsSql =
      deps?.operationsSqlOverride ?? (await getOperationsSql());
    const socialSql = deps?.socialSqlOverride ?? (await getSocialSql());

    // A fila usa leases e FOR UPDATE SKIP LOCKED no próprio SOCIAL.
    // Não precisa de advisory lock global nem de conexão com o CORE antigo.
    const recoveredLocks = await recoverStaleOutboxLocks(5, socialSql);
    const batch = await processSocialOutboxBatch({
      limit: outboxBatchLimit,
      coreSqlOverride: operationsSql,
      socialSqlOverride: socialSql,
    });
    const metrics = await getSocialOutboxMetrics(socialSql);

    return Response.json(
      {
        success: true,
        limits: { outboxBatchLimit },
        recoveredLocks,
        batch,
        metrics,
      },
      {
        status: 200,
        headers: {
          "Cache-Control": "no-store",
          "CDN-Cache-Control": "no-store",
        },
      },
    );
  } catch (err) {
    const sanitizedError = sanitizeSocialErrorMessage(err);
    console.error(
      "[cron/social-outbox] Falha ao processar fila do outbox social:",
      sanitizedError,
    );
    return Response.json(
      {
        success: false,
        error: "Falha ao processar outbox social",
        detail: sanitizedError,
      },
      {
        status: 500,
        headers: {
          "Cache-Control": "no-store",
          "CDN-Cache-Control": "no-store",
        },
      },
    );
  }
}

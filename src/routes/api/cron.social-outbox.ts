import { createFileRoute } from "@tanstack/react-router";
import { getSql, LegacyCoreDisabledError, type Sql } from "@/lib/db";
import { getSocialSql } from "@/lib/social-db";
import { verifyCleanupCronSecret } from "@/routes/api/cron.cleanup-progress";
import {
  processSocialOutboxBatch,
  recoverStaleOutboxLocks,
  getSocialOutboxMetrics,
  sanitizeSocialErrorMessage,
} from "@/lib/social-outbox";
import { tryWithCoreAdvisoryLock } from "@/lib/core-block-outbox";

export interface SocialOutboxCronDeps {
  coreSqlOverride?: Sql;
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

  let outboxBatchLimit = 50;

  try {
    const url = new URL(request.url);
    outboxBatchLimit = parseBoundedIntParam(
      url.searchParams.get("outboxBatchLimit"),
      50,
      1,
      100,
    );
  } catch {
    // Fallback to safe defaults if URL parsing fails
  }

  try {
    const coreSql = deps?.coreSqlOverride ?? (await getSql());
    const socialSql = deps?.socialSqlOverride ?? (await getSocialSql());
    const hasCustomCoreOverride = deps?.coreSqlOverride !== undefined;

    const lockedExecution = await tryWithCoreAdvisoryLock(
      coreSql,
      "cron_social_outbox",
      hasCustomCoreOverride,
      async () => {
        // A autoridade de bloqueios migrou para SOCIAL. O worker antigo
        // CORE -> SOCIAL fica aposentado; o backfill de user_block ativos
        // para social_block_fences deve ocorrer antes do deploy deste cutover.
        const recoveredLocks = await recoverStaleOutboxLocks(5, socialSql);

        // 4. Drain bounded SOCIAL -> CORE notification outbox batch (including any unfollow cleanup queued above)
        const batchResult = await processSocialOutboxBatch({
          limit: outboxBatchLimit,
          coreSqlOverride: coreSql,
          socialSqlOverride: socialSql,
        });

        // 5. Collect sanitized queue metrics
        const metrics = await getSocialOutboxMetrics(socialSql);

        return {
          success: true,
          skippedConcurrentRun: false,
          limits: {
            outboxBatchLimit,
          },
          recoveredLocks,
          batch: batchResult,
          metrics,
        };
      },
    );

    if (!lockedExecution.acquired) {
      return Response.json(
        {
          success: true,
          skippedConcurrentRun: true,
          limits: {
            outboxBatchLimit,
          },
        },
        {
          status: 200,
          headers: {
            "Cache-Control": "no-store",
            "CDN-Cache-Control": "no-store",
          },
        },
      );
    }

    return Response.json(lockedExecution.value, {
      status: 200,
      headers: {
        "Cache-Control": "no-store",
        "CDN-Cache-Control": "no-store",
      },
    });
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
        status: err instanceof LegacyCoreDisabledError ? 503 : 500,
        headers: {
          "Cache-Control": "no-store",
          "CDN-Cache-Control": "no-store",
        },
      },
    );
  }
}

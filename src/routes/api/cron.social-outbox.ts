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
import {
  recoverStaleCoreBlockOutboxLocks,
  processCoreBlockOutboxBatch,
  getCoreBlockOutboxMetrics,
  reconcileCoreBlockOutbox,
  tryWithCoreAdvisoryLock,
} from "@/lib/core-block-outbox";

export interface SocialOutboxCronDeps {
  coreSqlOverride?: Sql;
  socialSqlOverride?: Sql;
  verifyCronSecret?: (request: Request) => boolean;
  reconcileCoreBlockOutboxFn?: typeof reconcileCoreBlockOutbox;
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
  let blockScanLimit = 50;
  let blockScanOffset = 0;

  try {
    const url = new URL(request.url);
    outboxBatchLimit = parseBoundedIntParam(
      url.searchParams.get("outboxBatchLimit"),
      50,
      1,
      100,
    );
    blockScanLimit = parseBoundedIntParam(
      url.searchParams.get("blockScanLimit"),
      50,
      1,
      200,
    );
    blockScanOffset = parseBoundedIntParam(
      url.searchParams.get("blockScanOffset"),
      0,
      0,
      100_000,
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
        // 1. Recover abandoned locks (older than 5 minutes)
        const [recoveredLocks, recoveredCoreBlockLocks] = await Promise.all([
          recoverStaleOutboxLocks(5, socialSql),
          recoverStaleCoreBlockOutboxLocks(5, coreSql),
        ]);

        // 2. Drain bounded CORE -> SOCIAL block outbox batch first
        const coreBlockBatch = await processCoreBlockOutboxBatch({
          limit: outboxBatchLimit,
          coreSqlOverride: coreSql,
          socialSqlOverride: socialSql,
        });

        // 3. Bounded periodic reconciliation (CORE user_block <-> SOCIAL follow_request / raced follow)
        let reconciliation: Awaited<
          ReturnType<typeof reconcileCoreBlockOutbox>
        > | null = null;
        let reconciliationError: string | null = null;
        try {
          const reconcileFn =
            deps?.reconcileCoreBlockOutboxFn ?? reconcileCoreBlockOutbox;
          reconciliation = await reconcileFn({
            coreSqlOverride: coreSql,
            socialSqlOverride: socialSql,
            autoRepair: true,
            staleLockMinutes: 5,
            blockScanLimit,
            blockScanOffset,
            outboxBatchLimit,
          });
        } catch (recErr) {
          reconciliationError = sanitizeSocialErrorMessage(recErr);
          console.error(
            "[cron/social-outbox] Falha isolada na reconciliação CORE -> SOCIAL:",
            reconciliationError,
          );
        }

        // 4. Drain bounded SOCIAL -> OPERATIONS notification outbox batch (including any unfollow cleanup queued above)
        const batchResult = await processSocialOutboxBatch({
          limit: outboxBatchLimit,
          coreSqlOverride: coreSql,
          socialSqlOverride: socialSql,
        });

        // 5. Collect sanitized queue metrics
        const [metrics, coreBlockMetrics] = await Promise.all([
          getSocialOutboxMetrics(socialSql),
          getCoreBlockOutboxMetrics(coreSql),
        ]);

        return {
          success: true,
          skippedConcurrentRun: false,
          limits: {
            outboxBatchLimit,
            blockScanLimit,
            blockScanOffset,
          },
          recoveredLocks,
          recoveredCoreBlockLocks,
          batch: batchResult,
          coreBlockBatch,
          reconciliation,
          ...(reconciliationError ? { reconciliationError } : {}),
          metrics,
          coreBlockMetrics,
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
            blockScanLimit,
            blockScanOffset,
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

import { createFileRoute } from "@tanstack/react-router";
import { verifyCleanupCronSecret } from "@/routes/api/cron.cleanup-progress";
import {
  processSocialOutboxBatch,
  recoverStaleOutboxLocks,
  getSocialOutboxMetrics,
} from "@/lib/social-outbox";

export const Route = createFileRoute("/api/cron/social-outbox")({
  server: {
    handlers: {
      GET: async ({ request }) => handleSocialOutboxCron(request),
      POST: async ({ request }) => handleSocialOutboxCron(request),
    },
  },
});

async function handleSocialOutboxCron(request: Request): Promise<Response> {
  if (!verifyCleanupCronSecret(request)) {
    return new Response("Unauthorized", { status: 401 });
  }

  try {
    // 1. Recover any abandoned locks (older than 5 minutes)
    const recoveredLocks = await recoverStaleOutboxLocks(5);

    // 2. Process batch of pending / retriable events
    const batchResult = await processSocialOutboxBatch({ limit: 50 });

    // 3. Collect current queue metrics
    const metrics = await getSocialOutboxMetrics();

    return Response.json({
      success: true,
      recoveredLocks,
      batch: batchResult,
      metrics,
    });
  } catch (err) {
    console.error("[cron/social-outbox] Falha ao processar fila do outbox social:", err);
    return Response.json(
      { error: "Falha ao processar outbox social" },
      { status: 500 },
    );
  }
}

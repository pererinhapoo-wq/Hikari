import { createFileRoute } from "@tanstack/react-router";
import { getSql } from "@/lib/db";
import {
  drainProgressFromQueue,
  ackDrainedProgress,
  requeueProgressItems,
  ProgressRedisUnavailableError,
  isRedisTimeoutError,
  sanitizeRedisErrorMessage,
  type DrainProgressResult,
} from "@/lib/redis";

export interface DrainProgressCronDeps {
  drainProgressFromQueue?: typeof drainProgressFromQueue;
  ackDrainedProgress?: typeof ackDrainedProgress;
  requeueProgressItems?: typeof requeueProgressItems;
  getSql?: typeof getSql;
  verifyCronSecret?: (request: Request) => boolean;
}

export function verifyCronSecret(request: Request): boolean {
  const cronSecret = process.env.CRON_SECRET?.trim();
  const isProduction =
    process.env.NODE_ENV?.trim().toLowerCase() === "production" ||
    process.env.VERCEL_ENV?.trim().toLowerCase() === "production";
  if (!cronSecret) {
    if (isProduction) {
      return false; // Falha fechada em produção se CRON_SECRET não estiver configurado
    }
    return true; // Permitir em desenvolvimento local quando não configurado
  }
  const authHeader = request.headers.get("authorization");
  if (authHeader === `Bearer ${cronSecret}`) return true;
  const customHeader = request.headers.get("x-cron-secret");
  if (customHeader === cronSecret) return true;
  return false;
}

export const Route = createFileRoute("/api/cron/drain-progress")({
  server: {
    handlers: {
      GET: async ({ request }) => handleDrainProgressRequest(request),
      POST: async ({ request }) => handleDrainProgressRequest(request),
    },
  },
});

export async function handleDrainProgressRequest(
  request: Request,
  deps?: DrainProgressCronDeps,
): Promise<Response> {
  const isAuthorized = (deps?.verifyCronSecret ?? verifyCronSecret)(request);
  if (!isAuthorized) {
    return new Response("Unauthorized", { status: 401 });
  }

  const drainFn = deps?.drainProgressFromQueue ?? drainProgressFromQueue;
  const ackFn = deps?.ackDrainedProgress ?? ackDrainedProgress;
  const requeueFn = deps?.requeueProgressItems ?? requeueProgressItems;
  const getSqlFn = deps?.getSql ?? getSql;

  let batch: DrainProgressResult | null = null;
  let stage: "drain" | "db" | "ack" = "drain";
  let persistedInDb = false;

  try {
    batch = await drainFn(500);
    if (!batch || batch.items.length === 0) {
      if (batch?.hasProcessingBatch && batch.batchId) {
        // Todos os itens drenados estavam com hash ausente/expirado ou malformado:
        // a inconsistência já foi registrada no dreno e confirmamos o lote para não criar órfãos nem loop infinito.
        stage = "ack";
        const ackResult = await ackFn(batch.batchId);
        return Response.json({
          drained: 0,
          inserted: 0,
          acked: ackResult.acked,
          missingHashes: batch.missingHashes?.length ?? 0,
          malformedEntries: batch.malformedEntries?.length ?? 0,
        });
      }
      return Response.json({ drained: 0, inserted: 0 });
    }

    stage = "db";
    const items = batch.items;
    const sql = await getSqlFn();

    // Montar query de inserção em lote (batch upsert)
    const valueClauses: string[] = [];
    const params: unknown[] = [];
    let pIdx = 1;

    for (const item of items) {
      valueClauses.push(
        `($${pIdx}, $${pIdx + 1}, $${pIdx + 2}, $${pIdx + 3}, $${pIdx + 4}::timestamptz)`,
      );
      params.push(
        item.userKey,
        item.episodeId,
        item.position,
        item.duration,
        item.updated_at,
      );
      pIdx += 5;
    }

    const query = `
      INSERT INTO "progress" ("user_key", "episode_id", "position", "duration", "updated_at")
      VALUES ${valueClauses.join(", ")}
      ON CONFLICT ("user_key", "episode_id")
      DO UPDATE SET
        "position" = EXCLUDED."position",
        "duration" = EXCLUDED."duration",
        "updated_at" = EXCLUDED."updated_at"
      WHERE "progress"."updated_at" < EXCLUDED."updated_at";
    `;

    await sql.query(query, params);
    persistedInDb = true;

    // Confirma dreno bem-sucedido (valida lease do batchId antes de remover lista e lease)
    stage = "ack";
    const ackResult = await ackFn(batch.batchId);

    return Response.json({
      drained: items.length,
      success: true,
      acked: ackResult.acked,
      ...(ackResult.acked ? {} : { ackReason: ackResult.reason }),
      ...(batch.missingHashes?.length
        ? { missingHashes: batch.missingHashes.length }
        : {}),
    });
  } catch (err) {
    const { errorName, errorMessage } = sanitizeRedisErrorMessage(err);
    console.error("[cron/drain-progress] Erro ao drenar progresso:", {
      stage,
      errorName,
      errorMessage,
    });
    if (
      batch &&
      batch.batchId &&
      !persistedInDb &&
      !(err instanceof ProgressRedisUnavailableError) &&
      (batch.items.length > 0 || batch.hasProcessingBatch)
    ) {
      await requeueFn(batch.items, batch.batchId).catch(() => {});
    }
    if (stage !== "db" && isRedisTimeoutError(err)) {
      return Response.json(
        { error: "Timeout no Redis ao drenar progresso" },
        { status: 504 },
      );
    }
    if (err instanceof ProgressRedisUnavailableError) {
      return Response.json(
        { error: "Serviço de fila Redis obrigatório indisponível ou não configurado" },
        { status: 503 },
      );
    }
    return Response.json(
      { error: "Falha ao drenar progresso para Postgres" },
      { status: 500 },
    );
  }
}

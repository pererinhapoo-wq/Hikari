import { createFileRoute } from "@tanstack/react-router";
import { getSql, isLegacyCoreDisabled, LegacyCoreDisabledError } from "@/lib/db";
import {
  remapSimpleProgressEpisodeIds,
  resolveCanonicalProgressEpisodeIdsBatch,
} from "@/lib/anime-identity";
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

  if (!deps?.getSql && isLegacyCoreDisabled()) {
    return Response.json(
      { error: "Dreno de progresso temporariamente indisponível (Neon CORE legado desativado)." },
      { status: 503 },
    );
  }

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
          processed: 0,
          inserted: 0,
          updated: 0,
          skipped: 0,
          success: true,
          acked: ackResult.acked,
          ...(ackResult.acked ? {} : { ackReason: ackResult.reason }),
          missingHashes: batch.missingHashes?.length ?? 0,
          malformedEntries: batch.malformedEntries?.length ?? 0,
        });
      }
      return Response.json({
        drained: 0,
        processed: 0,
        inserted: 0,
        updated: 0,
        skipped: 0,
        success: true,
      });
    }

    stage = "db";
    const items = batch.items;
    const sql = await getSqlFn();

    // Resolver episodeIds históricos/sintéticos de forma em lote para evitar gravação de órfãos
    const canonicalEpisodeMap = await resolveCanonicalProgressEpisodeIdsBatch(
      sql,
      items.map((item) => item.episodeId),
    );

    if (canonicalEpisodeMap.size > 0) {
      const remapPairs: Array<{ oldEpId: string; newEpId: string }> = [];
      for (const [oldEpId, newEpId] of canonicalEpisodeMap.entries()) {
        if (oldEpId && newEpId && oldEpId !== newEpId) {
          remapPairs.push({ oldEpId, newEpId });
        }
      }
      if (remapPairs.length > 0) {
        await remapSimpleProgressEpisodeIds(sql, remapPairs);
      }
    }

    // Deduplicar itens no mesmo lote que convergem para o mesmo (userKey, episodeId canônico)
    // preservando o timestamp mais recente (e maior posição em caso de empate), evitando erro 21000
    const mergedItemsMap = new Map<string, (typeof items)[number]>();
    for (const rawItem of items) {
      const resolvedEpisodeId =
        canonicalEpisodeMap.get(rawItem.episodeId) ?? rawItem.episodeId;
      const item =
        resolvedEpisodeId === rawItem.episodeId
          ? rawItem
          : { ...rawItem, episodeId: resolvedEpisodeId };
      const key = `${item.userKey}\u0000${item.episodeId}`;
      const existing = mergedItemsMap.get(key);
      if (!existing) {
        mergedItemsMap.set(key, item);
        continue;
      }
      const existingMs = Date.parse(existing.updated_at);
      const nextMs = Date.parse(item.updated_at);
      const existingValid = Number.isFinite(existingMs);
      const nextValid = Number.isFinite(nextMs);
      let takeIncoming = false;
      if (existingValid && nextValid) {
        if (nextMs > existingMs) {
          takeIncoming = true;
        } else if (nextMs === existingMs) {
          takeIncoming =
            item.position > existing.position ||
            (item.position === existing.position && item.duration > existing.duration);
        }
      } else if (item.updated_at > existing.updated_at) {
        takeIncoming = true;
      }
      if (takeIncoming) {
        mergedItemsMap.set(key, item);
      }
    }
    const canonicalItems = Array.from(mergedItemsMap.values());

    // Montar query de inserção em lote (batch upsert)
    const valueClauses: string[] = [];
    const params: unknown[] = [];
    let pIdx = 1;

    for (const item of canonicalItems) {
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
      WHERE "progress"."updated_at" < EXCLUDED."updated_at"
      RETURNING (xmax = 0) AS "inserted";
    `;

    const upsertRows = await sql.query<{ inserted?: boolean }>(query, params);
    persistedInDb = true;

    const hasReturningBreakdown =
      Array.isArray(upsertRows) &&
      upsertRows.every((row) => typeof row?.inserted === "boolean");

    const insertedCount = hasReturningBreakdown
      ? upsertRows.filter((row) => row.inserted === true).length
      : undefined;
    const updatedCount = hasReturningBreakdown
      ? upsertRows.filter((row) => row.inserted === false).length
      : undefined;
    const skippedCount =
      insertedCount !== undefined && updatedCount !== undefined
        ? Math.max(0, canonicalItems.length - insertedCount - updatedCount)
        : undefined;

    // Confirma dreno bem-sucedido (valida lease do batchId antes de remover lista e lease)
    stage = "ack";
    const ackResult = await ackFn(batch.batchId);

    return Response.json({
      drained: items.length,
      processed: items.length,
      ...(insertedCount !== undefined ? { inserted: insertedCount } : {}),
      ...(updatedCount !== undefined ? { updated: updatedCount } : {}),
      ...(skippedCount !== undefined ? { skipped: skippedCount } : {}),
      success: true,
      acked: ackResult.acked,
      ...(ackResult.acked ? {} : { ackReason: ackResult.reason }),
      ...(batch.missingHashes?.length
        ? { missingHashes: batch.missingHashes.length }
        : {}),
      ...(batch.malformedEntries?.length
        ? { malformedEntries: batch.malformedEntries.length }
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
    if (err instanceof LegacyCoreDisabledError) {
      return Response.json({ error: err.message }, { status: 503 });
    }
    return Response.json(
      { error: "Falha ao drenar progresso para Postgres" },
      { status: 500 },
    );
  }
}

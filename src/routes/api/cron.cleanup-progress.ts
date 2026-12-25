import { createFileRoute } from "@tanstack/react-router";
import { getSql, isLegacyCoreDisabled, LegacyCoreDisabledError } from "@/lib/db";

export function verifyCleanupCronSecret(request: Request): boolean {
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

export interface CleanupProgressCronDeps {
  getSql?: typeof getSql;
  verifyCronSecret?: (request: Request) => boolean;
}

export const Route = createFileRoute("/api/cron/cleanup-progress")({
  server: {
    handlers: {
      GET: async ({ request }) => handleCleanupProgressRequest(request),
      POST: async ({ request }) => handleCleanupProgressRequest(request),
    },
  },
});

export async function handleCleanupProgressRequest(
  request: Request,
  deps?: CleanupProgressCronDeps,
): Promise<Response> {
  const verifyFn = deps?.verifyCronSecret ?? verifyCleanupCronSecret;
  if (!verifyFn(request)) {
    return new Response("Unauthorized", { status: 401 });
  }

  if (!deps?.getSql && isLegacyCoreDisabled()) {
    return Response.json(
      { error: "Limpeza de progresso temporariamente indisponível (Neon CORE legado desativado)." },
      { status: 503 },
    );
  }

  try {
    const sql = await (deps?.getSql ?? getSql)();

    // Sonda leve indexada (`progress_updated_at_idx`): se não houver nenhum registro
    // com mais de 180 dias, evita varredura `DISTINCT ON` + `DELETE` completa na tabela.
    const probe = await sql.query<{ hasExpired: boolean }>(
      `SELECT EXISTS (
         SELECT 1
         FROM "progress"
         WHERE "updated_at" < NOW() - INTERVAL '180 days'
         LIMIT 1
       ) AS "hasExpired";`,
    );

    if (!probe[0]?.hasExpired) {
      return Response.json({
        success: true,
        deleted: 0,
        skippedHeavyScan: true,
      });
    }

    // Remove linhas com updated_at > 180 dias, mas nunca apaga a linha mais recente de um episódio em andamento
    const query = `
      WITH latest_in_progress AS (
        SELECT DISTINCT ON ("user_key") "user_key", "episode_id"
        FROM "progress"
        WHERE "duration" > 0
          AND "position" > 0
          AND "position" < "duration" * 0.95
        ORDER BY "user_key", "updated_at" DESC
      )
      DELETE FROM "progress" p
      WHERE p."updated_at" < NOW() - INTERVAL '180 days'
        AND NOT EXISTS (
          SELECT 1
          FROM latest_in_progress lip
          WHERE lip."user_key" = p."user_key"
            AND lip."episode_id" = p."episode_id"
        )
      RETURNING p."user_key", p."episode_id";
    `;

    const deleted = await sql.query<{ user_key: string; episode_id: string }>(
      query,
    );

    return Response.json({
      success: true,
      deleted: deleted.length,
      skippedHeavyScan: false,
    });
  } catch (err) {
    if (err instanceof LegacyCoreDisabledError) {
      return Response.json({ error: err.message }, { status: 503 });
    }
    console.error("[cron/cleanup-progress] Erro ao limpar progresso antigo:", err);
    return Response.json(
      { error: "Falha ao executar limpeza diária de progresso" },
      { status: 500 },
    );
  }
}

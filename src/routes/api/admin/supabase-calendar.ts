import { createFileRoute } from "@tanstack/react-router";
import { assertSameSiteRequest, CrossSiteRequestError } from "@/lib/auth/isolation.server";
import { AdminGuardError, requireAdminUser } from "@/lib/auth/admin-guard";
import {
  getSupabaseMirrorDiagnostics,
  mirrorCalendarToSupabase,
} from "@/lib/supabase-sync.server";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, private",
  Pragma: "no-cache",
  "X-Content-Type-Options": "nosniff",
} as const;

export const Route = createFileRoute("/api/admin/supabase-calendar")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        try {
          assertSameSiteRequest();
          const adminId = await requireAdminUser(request);
          const diagnostics = await getSupabaseMirrorDiagnostics();

          return Response.json(
            {
              ok: diagnostics.errors.length === 0,
              adminId,
              diagnostics,
            },
            {
              status: 200,
              headers: NO_STORE_HEADERS,
            },
          );
        } catch (err) {
          if (err instanceof CrossSiteRequestError) {
            return Response.json(
              { error: "Origem cruzada não permitida." },
              { status: err.status, headers: NO_STORE_HEADERS },
            );
          }
          if (err instanceof AdminGuardError) {
            return Response.json(
              { error: err.message },
              { status: err.status, headers: NO_STORE_HEADERS },
            );
          }
          const message = err instanceof Error ? err.message : "Erro desconhecido";
          return Response.json(
            {
              error: "Falha ao obter diagnóstico do Supabase Calendar.",
              detail: message.replace(/postgres:\/\/[^\s"']+/gi, "[REDACTED_URL]"),
            },
            { status: 500, headers: NO_STORE_HEADERS },
          );
        }
      },

      POST: async ({ request }) => {
        try {
          assertSameSiteRequest();
          const adminId = await requireAdminUser(request);

          let batchSize = 200;
          const textBody = await request.text().catch(() => "");
          if (textBody.trim()) {
            try {
              const body = JSON.parse(textBody) as { batchSize?: number };
              if (typeof body.batchSize === "number" && body.batchSize >= 10 && body.batchSize <= 1000) {
                batchSize = body.batchSize;
              }
            } catch {
              return Response.json(
                { error: "Corpo da requisição deve ser um JSON válido." },
                { status: 400, headers: NO_STORE_HEADERS },
              );
            }
          }

          // 1. Diagnóstico mandatório antes de qualquer espelhamento
          const diagnostics = await getSupabaseMirrorDiagnostics();
          if (!diagnostics.neonConnected) {
            return Response.json(
              {
                error: "Operação interrompida: Conexão com Neon indisponível.",
                cause: "Falha de conexão com a fonte de verdade.",
                diagnostics,
              },
              { status: 503, headers: NO_STORE_HEADERS },
            );
          }
          if (!diagnostics.supabaseConnected) {
            return Response.json(
              {
                error: "Operação interrompida: Conexão com Supabase indisponível.",
                cause: "Falha de conexão com o banco de destino.",
                diagnostics,
              },
              { status: 503, headers: NO_STORE_HEADERS },
            );
          }
          if (!diagnostics.redisConnected || !diagnostics.distributedLockWorking) {
            return Response.json(
              {
                error: "Operação interrompida: Lock distribuído Redis indisponível.",
                cause: "Garantia de exclusão mútua não pode ser assegurada.",
                diagnostics,
              },
              { status: 503, headers: NO_STORE_HEADERS },
            );
          }
          if (!diagnostics.schemaValid) {
            return Response.json(
              {
                error: "Operação interrompida: Schema incompatível no Supabase.",
                cause: "Estrutura de tabelas do destino divergente da esperada.",
                diagnostics,
              },
              { status: 503, headers: NO_STORE_HEADERS },
            );
          }

          // 2. Executa sincronização manual e controlada
          const result = await mirrorCalendarToSupabase({ batchSize });

          return Response.json(
            {
              ok: result.ok,
              adminId,
              scheduleSyncedCount: result.scheduleSyncedCount,
              recurrencesSyncedCount: result.recurrencesSyncedCount,
              sourceConnected: result.sourceConnected,
              destinationConnected: result.destinationConnected,
              ...(result.orphanDiagnostics
                ? { orphanDiagnostics: result.orphanDiagnostics }
                : {}),
              errors: result.errors,
            },
            {
              status: result.ok ? 200 : 502,
              headers: NO_STORE_HEADERS,
            },
          );
        } catch (err) {
          if (err instanceof CrossSiteRequestError) {
            return Response.json(
              { error: "Origem cruzada não permitida." },
              { status: err.status, headers: NO_STORE_HEADERS },
            );
          }
          if (err instanceof AdminGuardError) {
            return Response.json(
              { error: err.message },
              { status: err.status, headers: NO_STORE_HEADERS },
            );
          }
          const message = err instanceof Error ? err.message : "Erro desconhecido";
          return Response.json(
            {
              error: "Falha na sincronização do Supabase Calendar.",
              detail: message.replace(/postgres:\/\/[^\s"']+/gi, "[REDACTED_URL]"),
            },
            { status: 500, headers: NO_STORE_HEADERS },
          );
        }
      },
    },
  },
});

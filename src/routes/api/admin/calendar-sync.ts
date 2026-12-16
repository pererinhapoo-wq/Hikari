import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { assertSameSiteRequest, CrossSiteRequestError } from "@/lib/auth/isolation.server";
import { AdminGuardError, requireAdminUser } from "@/lib/auth/admin-guard";
import {
  createReadOnlySql,
  getCalendarSyncStatus,
  ReadOnlyGuardError,
  runAdminCalendarSync,
  sanitizeCalendarSyncErrorMessage,
} from "@/lib/calendar-sync.server";
import { getSql } from "@/lib/db";
import {
  EXTERNAL_ANILIST_DISABLED_MESSAGE,
  isExternalAniListEnabled,
} from "@/lib/anilist-mode";

const dryRunCursorSchema = z.object({
  mode: z.string().min(1).max(32),
  stage: z.string().min(1).max(64),
  page: z.number().int().min(1).max(5000),
  seasonIndex: z.number().int().min(0).max(500),
  startedAt: z.number().int().min(0),
  updatedAt: z.number().int().min(0).optional(),
});

const syncRequestSchema = z.object({
  mode: z.enum(["schedule", "incremental", "full"]).default("schedule"),
  scheduleDaysForward: z.number().int().min(7).max(180).optional(),
  dryRun: z.boolean().optional().default(false),
  dryRunCursor: dryRunCursorSchema.nullable().optional(),
  timeBudgetMs: z.number().int().min(5000).max(25000).optional(),
});

export const Route = createFileRoute("/api/admin/calendar-sync")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        try {
          assertSameSiteRequest();
          const adminId = await requireAdminUser(request);
          const status = await getCalendarSyncStatus();

          return Response.json({
            ok: true,
            adminId,
            externalAniListEnabled: isExternalAniListEnabled(),
            ...status,
          });
        } catch (err) {
          if (err instanceof CrossSiteRequestError) {
            return Response.json(
              { error: "Origem cruzada não permitida." },
              { status: err.status },
            );
          }
          if (err instanceof AdminGuardError) {
            return Response.json({ error: err.message }, { status: err.status });
          }
          console.error(
            "[api/admin/calendar-sync] Erro no GET:",
            sanitizeCalendarSyncErrorMessage(err instanceof Error ? err.message : String(err)),
          );
          return Response.json(
            { error: "Erro interno ao consultar status da sincronização do calendário." },
            { status: 500 },
          );
        }
      },

      POST: async ({ request }) => {
        try {
          assertSameSiteRequest();
          const adminId = await requireAdminUser(request);

          if (!isExternalAniListEnabled()) {
            return Response.json(
              {
                ok: false,
                disabled: true,
                error: EXTERNAL_ANILIST_DISABLED_MESSAGE,
              },
              { status: 503 },
            );
          }

          let rawBody: unknown = {};
          const textBody = await request.text().catch(() => "");
          if (textBody.trim()) {
            try {
              rawBody = JSON.parse(textBody);
            } catch {
              return Response.json({ error: "JSON inválido." }, { status: 400 });
            }
          }

          const parsed = syncRequestSchema.safeParse(rawBody);
          if (!parsed.success) {
            return Response.json(
              {
                error:
                  parsed.error.issues[0]?.message ||
                  "Parâmetros de sincronização inválidos.",
              },
              { status: 400 },
            );
          }

          const { mode, scheduleDaysForward, dryRun, dryRunCursor, timeBudgetMs } =
            parsed.data;

          const result = await runAdminCalendarSync({
            mode,
            dryRun,
            dryRunCursor: dryRunCursor ?? null,
            scheduleDaysForward: scheduleDaysForward ?? 90,
            timeBudgetMs: timeBudgetMs ?? (dryRun ? 18000 : 25000),
            request,
          });

          if (result.status === "skipped_locked") {
            return Response.json(
              {
                ok: false,
                error:
                  "Já existe uma sincronização administrativa da AniList em andamento.",
                result,
              },
              { status: 409 },
            );
          }

          const status = dryRun
            ? await getCalendarSyncStatus({
                sql: createReadOnlySql(await getSql()),
              })
            : await getCalendarSyncStatus();

          let message: string;
          if (dryRun) {
            message = result.paused
              ? `Simulação somente leitura pausada após orçamento do lote (${result.totalProcessed ?? 0} registros analisados, zero gravações realizadas).`
              : `Simulação completa somente leitura concluída — nenhuma gravação foi realizada (${result.totalUpdated ?? 0} atualizações simuladas, ${result.totalInserted ?? 0} novos, ${result.importedSchedulesCount ?? 0} entradas de calendário).`;
          } else {
            message =
              result.status === "paused_checkpoint"
                ? `Sincronização avançou e salvou checkpoint (${result.importedSchedulesCount ?? 0} horários importados nesta etapa). Clique para retomar.`
                : `Sincronização concluída (${result.importedSchedulesCount ?? 0} horários em catalog_airing_schedule, ${result.totalInserted ?? 0} animes inseridos, ${result.totalUpdated ?? 0} atualizados).`;
          }

          return Response.json({
            ok: true,
            adminId,
            result,
            ...status,
            message,
          });
        } catch (err) {
          if (err instanceof CrossSiteRequestError) {
            return Response.json(
              { error: "Origem cruzada não permitida." },
              { status: err.status },
            );
          }
          if (err instanceof AdminGuardError) {
            return Response.json({ error: err.message }, { status: err.status });
          }
          if (err instanceof ReadOnlyGuardError) {
            return Response.json({ error: err.message }, { status: err.status });
          }
          const safeMsg = sanitizeCalendarSyncErrorMessage(
            err instanceof Error ? err.message : String(err),
          );
          console.error("[api/admin/calendar-sync] Erro no POST:", safeMsg);
          return Response.json(
            {
              error:
                safeMsg ||
                "Erro interno ao executar sincronização do calendário.",
            },
            { status: 500 },
          );
        }
      },
    },
  },
});

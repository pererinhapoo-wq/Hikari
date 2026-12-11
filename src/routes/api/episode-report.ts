import { randomUUID } from "node:crypto";
import { createFileRoute } from "@tanstack/react-router";
import { getSql, type Sql } from "@/lib/db";
import { resolveApiUser } from "@/lib/auth/api-session";
import {
  assertSameSiteRequest,
  CrossSiteRequestError,
} from "@/lib/auth/isolation.server";
import { hasPlausibleHikariAuthCredential } from "@/lib/ssr-cache-policy";
import {
  buildAdaptiveGateErrorResponse,
  evaluateAdaptiveGate,
  extractTrustedClientIp,
  hashSecurityIdentifier,
} from "@/lib/security/adaptive-gate.server";
import {
  EPISODE_REPORT_BURST_MAX_COUNT,
  EPISODE_REPORT_BURST_WINDOW_MINUTES,
  EPISODE_REPORT_DEDUP_WINDOW_MINUTES,
  EPISODE_REPORT_MAX_BODY_BYTES,
  validateEpisodeReportPayload,
} from "@/lib/episode-report";

const NO_STORE_HEADERS = {
  "Cache-Control": "private, no-cache, no-store, must-revalidate",
  "CDN-Cache-Control": "private, no-store",
};

export interface EpisodeReportRouteDeps {
  assertSameSite?: () => void;
  evaluateGate?: typeof evaluateAdaptiveGate;
  getSql?: () => Promise<Sql>;
  resolveUser?: typeof resolveApiUser;
  generateId?: () => string;
}

interface AtomicEpisodeReportResultRow {
  insertedId?: string | null;
  insertedStatus?: string | null;
  duplicateId?: string | null;
  burstCount?: number | string | null;
}

function buildReporterKey(
  request: Request,
  reporterUserId: string | null,
): string {
  if (reporterUserId) {
    return `user:${reporterUserId}`;
  }
  const ip = extractTrustedClientIp(request.headers) ?? "unknown-ip";
  const ua = (request.headers.get("user-agent") || "").trim().slice(0, 120);
  return `anon:${hashSecurityIdentifier(`episode-report:${ip}|${ua}`)}`;
}

export async function handlePostEpisodeReport(
  request: Request,
  deps?: EpisodeReportRouteDeps,
): Promise<Response> {
  try {
    (deps?.assertSameSite ?? assertSameSiteRequest)();

    const contentLengthHeader = request.headers.get("content-length");
    if (contentLengthHeader) {
      const contentLength = Number(contentLengthHeader);
      if (
        Number.isFinite(contentLength) &&
        contentLength > EPISODE_REPORT_MAX_BODY_BYTES
      ) {
        return Response.json(
          {
            ok: false,
            code: "PAYLOAD_TOO_LARGE",
            error: "Os dados enviados excedem o tamanho máximo permitido.",
          },
          { status: 413, headers: NO_STORE_HEADERS },
        );
      }
    }

    let rawText: string;
    try {
      rawText = await request.text();
    } catch {
      return Response.json(
        {
          ok: false,
          code: "INVALID_JSON",
          error: "Não foi possível ler os dados enviados.",
        },
        { status: 400, headers: NO_STORE_HEADERS },
      );
    }

    if (
      new TextEncoder().encode(rawText).byteLength >
      EPISODE_REPORT_MAX_BODY_BYTES
    ) {
      return Response.json(
        {
          ok: false,
          code: "PAYLOAD_TOO_LARGE",
          error: "Os dados enviados excedem o tamanho máximo permitido.",
        },
        { status: 413, headers: NO_STORE_HEADERS },
      );
    }

    let rawBody: unknown;
    try {
      rawBody = JSON.parse(rawText);
    } catch {
      return Response.json(
        {
          ok: false,
          code: "INVALID_JSON",
          error: "Formato de dados inválido.",
        },
        { status: 400, headers: NO_STORE_HEADERS },
      );
    }

    const validated = validateEpisodeReportPayload(rawBody);
    if (!validated.ok) {
      return Response.json(
        {
          ok: false,
          code: "VALIDATION_ERROR",
          error: validated.error,
        },
        { status: 400, headers: NO_STORE_HEADERS },
      );
    }

    const gate = await (deps?.evaluateGate ?? evaluateAdaptiveGate)({
      request,
      scope: "episode_report",
    });
    if (gate.status !== "allow") {
      return buildAdaptiveGateErrorResponse(gate);
    }

    const sql = await (deps?.getSql ?? getSql)();

    // Diagnóstico pontual e temporário da conexão real de produção (sem expor credenciais)
    try {
      const diagRows = await sql.query<{
        database_name: string | null;
        current_schema: string | null;
        search_path: string | null;
        qualified_table: string | null;
        unqualified_table: string | null;
      }>(`
        SELECT
          current_database() AS database_name,
          current_schema() AS current_schema,
          current_setting('search_path') AS search_path,
          to_regclass('public.episode_report')::text AS qualified_table,
          to_regclass('episode_report')::text AS unqualified_table;
      `);
      const diagRow = Array.isArray(diagRows)
        ? diagRows[0]
        : (diagRows as { rows?: Array<{
            database_name: string | null;
            current_schema: string | null;
            search_path: string | null;
            qualified_table: string | null;
            unqualified_table: string | null;
          }> })?.rows?.[0];

      console.info("[api/episode-report:diagnostic]", {
        database_name: diagRow?.database_name ?? null,
        current_schema: diagRow?.current_schema ?? null,
        search_path: diagRow?.search_path ?? null,
        qualified_table: diagRow?.qualified_table ?? null,
        unqualified_table: diagRow?.unqualified_table ?? null,
      });
    } catch (diagErr) {
      console.warn(
        "[api/episode-report:diagnostic] Falha ao coletar diagnóstico da conexão:",
        diagErr instanceof Error ? diagErr.message : String(diagErr),
      );
    }

    // Só consulta sessão quando há credencial plausível na requisição,
    // evitando consultas desnecessárias para visitantes anônimos.
    let reporterUserId: string | null = null;
    if (hasPlausibleHikariAuthCredential(request.headers)) {
      try {
        const apiUser = await (deps?.resolveUser ?? resolveApiUser)(
          request,
          sql,
        );
        if (apiUser?.id && apiUser.id !== "dev-user") {
          reporterUserId = apiUser.id;
        }
      } catch {
        reporterUserId = null;
      }
    }

    const payload = validated.data;
    const reporterKey = buildReporterKey(request, reporterUserId);
    const reportId = deps?.generateId
      ? deps.generateId()
      : `eprep-${randomUUID()}`;

    // Consulta única atômica: valida duplicidade recente + rajada anti-spam
    // e registra apenas o relato em "episode_report" sem alterar episódio ou fontes.
    const rawResult = await sql.query<AtomicEpisodeReportResultRow>(
      `
        WITH recent_duplicate AS (
          SELECT "id"
          FROM "episode_report"
          WHERE "reporterKey" = $1
            AND "episodeKey" = $2
            AND "reason" = $3
            AND "status" = 'pending'
            AND "createdAt" >= (CURRENT_TIMESTAMP - ($12::int * INTERVAL '1 minute'))
          ORDER BY "createdAt" DESC
          LIMIT 1
        ),
        recent_burst AS (
          SELECT COUNT(*)::int AS "cnt"
          FROM "episode_report"
          WHERE "reporterKey" = $1
            AND "createdAt" >= (CURRENT_TIMESTAMP - ($13::int * INTERVAL '1 minute'))
        ),
        inserted AS (
          INSERT INTO "episode_report" (
            "id",
            "animeId",
            "internalAnimeId",
            "animeTitle",
            "episodeId",
            "episodeNumber",
            "hikariPlayerEpisodeId",
            "episodeKey",
            "reason",
            "description",
            "reporterUserId",
            "reporterKey",
            "status",
            "createdAt",
            "updatedAt"
          )
          SELECT
            $4,
            $5,
            $6,
            $7,
            $8,
            $9,
            $10,
            $2,
            $3,
            $11,
            $14,
            $1,
            'pending',
            CURRENT_TIMESTAMP,
            CURRENT_TIMESTAMP
          WHERE NOT EXISTS (SELECT 1 FROM recent_duplicate)
            AND (SELECT "cnt" FROM recent_burst) < $15::int
          RETURNING "id", "status"
        )
        SELECT
          (SELECT "id" FROM inserted) AS "insertedId",
          (SELECT "status" FROM inserted) AS "insertedStatus",
          (SELECT "id" FROM recent_duplicate) AS "duplicateId",
          (SELECT "cnt" FROM recent_burst) AS "burstCount"
      `,
      [
        reporterKey,
        payload.episodeKey,
        payload.reason,
        reportId,
        payload.animeId,
        payload.internalAnimeId,
        payload.animeTitle,
        payload.episodeId,
        payload.episodeNumber,
        payload.hikariPlayerEpisodeId,
        payload.description,
        EPISODE_REPORT_DEDUP_WINDOW_MINUTES,
        EPISODE_REPORT_BURST_WINDOW_MINUTES,
        reporterUserId,
        EPISODE_REPORT_BURST_MAX_COUNT,
      ],
    );

    const rows = Array.isArray(rawResult)
      ? rawResult
      : (rawResult as { rows?: AtomicEpisodeReportResultRow[] })?.rows ?? [];
    const resultRow = rows[0];

    if (resultRow?.insertedId) {
      return Response.json(
        {
          ok: true,
          reportId: resultRow.insertedId,
          status: resultRow.insertedStatus || "pending",
          message:
            "Relato enviado com sucesso. Nossa equipe analisará este episódio.",
        },
        { status: 201, headers: NO_STORE_HEADERS },
      );
    }

    if (resultRow?.duplicateId) {
      return Response.json(
        {
          ok: false,
          code: "DUPLICATE_REPORT",
          error:
            "Você já enviou este mesmo relato para este episódio recentemente. Nossa equipe já recebeu o aviso.",
        },
        { status: 409, headers: NO_STORE_HEADERS },
      );
    }

    if (
      Number(resultRow?.burstCount ?? 0) >= EPISODE_REPORT_BURST_MAX_COUNT
    ) {
      return Response.json(
        {
          ok: false,
          code: "RATE_LIMITED",
          error:
            "Muitos relatos enviados em sequência. Aguarde alguns minutos antes de tentar novamente.",
        },
        {
          status: 429,
          headers: {
            ...NO_STORE_HEADERS,
            "Retry-After": String(EPISODE_REPORT_BURST_WINDOW_MINUTES * 60),
          },
        },
      );
    }

    throw new Error("Não foi possível confirmar o registro do relato.");
  } catch (err) {
    if (err instanceof CrossSiteRequestError) {
      return Response.json(
        {
          ok: false,
          code: "FORBIDDEN_ORIGIN",
          error: "Origem cruzada não permitida.",
        },
        { status: err.status, headers: NO_STORE_HEADERS },
      );
    }

    console.error("[api/episode-report] Erro técnico ao registrar relato:", {
      message: err instanceof Error ? err.message : String(err),
      stack: err instanceof Error ? err.stack : undefined,
      error: err,
    });
    return Response.json(
      {
        ok: false,
        code: "INTERNAL_ERROR",
        error:
          "Não foi possível registrar o relato neste momento. Tente novamente em instantes.",
      },
      { status: 500, headers: NO_STORE_HEADERS },
    );
  }
}

export const Route = createFileRoute("/api/episode-report")({
  server: {
    handlers: {
      POST: ({ request }) => handlePostEpisodeReport(request),
    },
  },
});

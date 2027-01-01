import { createFileRoute } from "@tanstack/react-router";
import { verifyAdminRequest } from "@/lib/auth/admin.server";
import { executeTursoCatalogPrimaryQuery } from "@/lib/turso-catalog";
import { TURSO_FTS5_COMBINED_TEXT_EXPR } from "@/lib/turso-catalog-config";

const HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, private",
  Pragma: "no-cache",
  "X-Content-Type-Options": "nosniff",
} as const;

function json(body: Record<string, unknown>, status = 200): Response {
  return Response.json(body, { status, headers: HEADERS });
}

function count(result: { rows: unknown[] }): number {
  const row = result.rows[0] as Record<string, unknown> | undefined;
  return Number(row?.total ?? 0) || 0;
}

function sampleIds(result: { rows: unknown[] }): string[] {
  return result.rows
    .map((row) => String((row as Record<string, unknown>).id ?? ""))
    .filter(Boolean);
}

async function handleGet(request: Request): Promise<Response> {
  try {
    await verifyAdminRequest(request);
  } catch {
    return json({ ok: false, error: "Acesso administrativo não autorizado." }, 403);
  }

  try {
    // Todas as consultas abaixo são SELECT. Não executa o comando FTS5
    // integrity-check, migrations, backfill, locks ou qualquer escrita.
    const [
      animeRes,
      ftsRes,
      distinctRes,
      missingRes,
      orphanRes,
      staleRes,
      missingSamples,
      orphanSamples,
      staleSamples,
    ] = await Promise.all([
      executeTursoCatalogPrimaryQuery(
        'SELECT COUNT(*) AS total FROM "catalog_anime"',
        [],
        { timeoutMs: 20_000 },
      ),
      executeTursoCatalogPrimaryQuery(
        'SELECT COUNT(*) AS total FROM "catalog_anime_fts"',
        [],
        { timeoutMs: 20_000 },
      ),
      executeTursoCatalogPrimaryQuery(
        'SELECT COUNT(DISTINCT "anime_id") AS total FROM "catalog_anime_fts"',
        [],
        { timeoutMs: 20_000 },
      ),
      executeTursoCatalogPrimaryQuery(
        `SELECT COUNT(*) AS total
         FROM "catalog_anime" a
         WHERE NOT EXISTS (
           SELECT 1 FROM "catalog_anime_fts" f WHERE f."anime_id" = a."id"
         )`,
        [],
        { timeoutMs: 20_000 },
      ),
      executeTursoCatalogPrimaryQuery(
        `SELECT COUNT(*) AS total
         FROM "catalog_anime_fts" f
         WHERE NOT EXISTS (
           SELECT 1 FROM "catalog_anime" a WHERE a."id" = f."anime_id"
         )`,
        [],
        { timeoutMs: 20_000 },
      ),
      executeTursoCatalogPrimaryQuery(
        `SELECT COUNT(*) AS total
         FROM "catalog_anime" a
         INNER JOIN "catalog_anime_fts" f ON f."anime_id" = a."id"
         WHERE f."combined_text" IS NOT (${TURSO_FTS5_COMBINED_TEXT_EXPR})`,
        [],
        { timeoutMs: 20_000 },
      ),
      executeTursoCatalogPrimaryQuery(
        `SELECT a."id" AS id FROM "catalog_anime" a
         WHERE NOT EXISTS (
           SELECT 1 FROM "catalog_anime_fts" f WHERE f."anime_id" = a."id"
         ) ORDER BY a."id" ASC LIMIT 20`,
        [],
        { timeoutMs: 20_000 },
      ),
      executeTursoCatalogPrimaryQuery(
        `SELECT f."anime_id" AS id FROM "catalog_anime_fts" f
         WHERE NOT EXISTS (
           SELECT 1 FROM "catalog_anime" a WHERE a."id" = f."anime_id"
         ) ORDER BY f."anime_id" ASC LIMIT 20`,
        [],
        { timeoutMs: 20_000 },
      ),
      executeTursoCatalogPrimaryQuery(
        `SELECT a."id" AS id FROM "catalog_anime" a
         INNER JOIN "catalog_anime_fts" f ON f."anime_id" = a."id"
         WHERE f."combined_text" IS NOT (${TURSO_FTS5_COMBINED_TEXT_EXPR})
         ORDER BY a."id" ASC LIMIT 20`,
        [],
        { timeoutMs: 20_000 },
      ),
    ]);

    const animeCount = count(animeRes);
    const ftsCount = count(ftsRes);
    const distinctFtsAnimeCount = count(distinctRes);
    const duplicateCount = Math.max(0, ftsCount - distinctFtsAnimeCount);
    const missingCount = count(missingRes);
    const orphanCount = count(orphanRes);
    const staleCount = count(staleRes);
    const populated = animeCount === ftsCount &&
      duplicateCount === 0 &&
      missingCount === 0 &&
      orphanCount === 0 &&
      staleCount === 0;

    return json({
      ok: true,
      readOnly: true,
      populated,
      backfillRequired: missingCount > 0,
      animeCount,
      ftsCount,
      distinctFtsAnimeCount,
      duplicateCount,
      missingCount,
      orphanCount,
      staleCount,
      missingSampleIds: sampleIds(missingSamples),
      orphanSampleIds: sampleIds(orphanSamples),
      staleSampleIds: sampleIds(staleSamples),
      message: populated
        ? "Índice FTS5 preenchido e consistente."
        : "Inspeção concluída. O índice apresenta diferenças; nenhum dado foi alterado.",
      checkedAt: new Date().toISOString(),
    });
  } catch {
    return json({
      ok: false,
      readOnly: true,
      errorCode: "FTS5_READ_ONLY_INSPECTION_FAILED",
      error: "Não foi possível consultar a integridade do índice FTS5. Nenhum dado foi alterado.",
    }, 503);
  }
}

export const Route = createFileRoute("/api/admin/turso-catalog-primary-fts-inspect")({
  server: {
    handlers: {
      GET: async ({ request }) => handleGet(request),
    },
  },
});

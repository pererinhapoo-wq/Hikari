import { createFileRoute } from "@tanstack/react-router";

type ProbeResult = { ok: boolean; code?: string; detail?: string };

function safeErrorCode(error: unknown): string {
  if (error && typeof error === "object") {
    const value = error as { code?: unknown; name?: unknown };
    if (typeof value.code === "string") return value.code;
    if (typeof value.name === "string") return value.name;
  }
  return "unknown";
}

function safeErrorDetail(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  const message = error.message.slice(0, 240);
  // Only expose generic quota/resource status text, never connection details.
  return /quota|exceed|suspend|resource|compute/i.test(message)
    ? message.replace(/postgres(?:ql)?:\/\/[^\s]+/gi, "[connection redacted]")
    : undefined;
}

// Temporary recovery probe. Uses read-only SELECT 1 and never returns credentials.
export const Route = createFileRoute("/api-recovery-dependencies-check")({
  server: {
    handlers: {
      GET: async () => {
        const checks: Record<string, ProbeResult> = {};

        // Legacy CORE is informational only: it is known to be quota-limited.
        try {
          const { getSql } = await import("@/lib/db");
          const sql = await getSql();
          const rows = await sql.query<{ ok: number }>("SELECT 1 AS ok");
          checks.core = { ok: Number(rows[0]?.ok) === 1 };
        } catch (error) {
          checks.core = { ok: false, code: safeErrorCode(error), detail: safeErrorDetail(error) };
        }

        try {
          const { getAuthDatabase } = await import("@/lib/auth/database.server");
          const database = getAuthDatabase();
          const result = await database.query("SELECT 1 AS ok");
          const firstRow = result.rows?.[0] as { ok?: unknown } | undefined;
          checks.core2 = { ok: Number(firstRow?.ok) === 1 };
        } catch (error) {
          checks.core2 = { ok: false, code: safeErrorCode(error), detail: safeErrorDetail(error) };
        }

        try {
          const { executeTursoCatalogQuery } = await import("@/lib/turso-catalog");
          const result = await executeTursoCatalogQuery("SELECT 1 AS ok");
          checks.turso = { ok: Number(result.rows[0]?.ok) === 1 };
        } catch (error) {
          checks.turso = { ok: false, code: safeErrorCode(error), detail: safeErrorDetail(error) };
        }

        try {
          const { getEpisodeSql } = await import("@/lib/episode-db");
          const sql = await getEpisodeSql();
          const rows = await sql.query<{ ok: number }>("SELECT 1 AS ok");
          checks.episodeStorage = { ok: Number(rows[0]?.ok) === 1 };
        } catch (error) {
          checks.episodeStorage = { ok: false, code: safeErrorCode(error), detail: safeErrorDetail(error) };
        }

        try {
          const { getConfiguredCatalogReadSource } = await import("@/lib/turso-errors");
          const source = getConfiguredCatalogReadSource();
          checks.catalogReadSource = { ok: source === "turso", code: source };
        } catch (error) {
          checks.catalogReadSource = { ok: false, code: safeErrorCode(error) };
        }

        try {
          const { isCore2FeatureEnabled } = await import("@/lib/core2-db");
          const enabled = isCore2FeatureEnabled("recent_episodes");
          checks.core2RecentEpisodes = { ok: enabled, code: enabled ? "enabled" : "disabled" };
        } catch (error) {
          checks.core2RecentEpisodes = { ok: false, code: safeErrorCode(error) };
        }

        // The retired CORE must not block recovery when active stores and routing flags work.
        const required = [
          checks.core2,
          checks.turso,
          checks.episodeStorage,
          checks.catalogReadSource,
          checks.core2RecentEpisodes,
        ];
        const ok = required.every((check) => check?.ok === true);
        return new Response(JSON.stringify({ ok, checks }), {
          status: ok ? 200 : 503,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
          },
        });
      },
    },
  },
});

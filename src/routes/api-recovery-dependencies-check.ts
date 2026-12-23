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

// Temporary TanStack Start recovery probe. Runs read-only SELECT 1 checks; never returns
// connection strings, tokens, or raw database error messages.
export const Route = createFileRoute("/api-recovery-dependencies-check")({
  server: {
    handlers: {
      GET: async () => {
        const checks: Record<string, ProbeResult> = {};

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

        const ok = Object.values(checks).every((check) => check.ok);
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
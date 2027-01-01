import { env } from "cloudflare:workers";
import { setRuntimeDbSource } from "./lib/db";
import handler, { createServerEntry } from "@tanstack/react-start/server-entry";

import { enforceSsrResponseCacheControl } from "./lib/ssr-cache-policy";

/**
 * Mantém o handler oficial do TanStack Start e aplica a política de cache
 * à resposta HTTP final antes de ela sair do Cloudflare Worker.
 */
export default createServerEntry({
  async fetch(request, opts) {
    const bindings = env as unknown as {
      HYPERDRIVE?: { connectionString?: string };
      HIKARI_ADMIN_DB_ENABLED?: string;
      HIKARI_ADMIN_DATABASE_URL?: string;
      DATABASE_URL_CORE_2?: string;
    };
    const connectionString = bindings.HYPERDRIVE?.connectionString;
    const runtime = globalThis as typeof globalThis & {
      __hikariCore1HyperdriveConnectionString?: string;
      __hikariAdminDbEnabled?: string;
      __hikariAdminDatabaseUrl?: string;
      __hikariAuthDatabaseUrl?: string;
    };
    runtime.__hikariCore1HyperdriveConnectionString = connectionString;
    // Cloudflare Worker bindings are not reliably exposed through process.env.
    // Inject only the dedicated Admin PostgreSQL settings; CORE 1 remains separate.
    runtime.__hikariAdminDbEnabled = bindings.HIKARI_ADMIN_DB_ENABLED;
    runtime.__hikariAdminDatabaseUrl = bindings.HIKARI_ADMIN_DATABASE_URL;
    // Better Auth uses its dedicated CORE 2 database. Cloudflare bindings are
    // request-scoped and are not reliably available through process.env.
    runtime.__hikariAuthDatabaseUrl = bindings.DATABASE_URL_CORE_2;
    setRuntimeDbSource(connectionString ? "neon" : "disabled");

    const response = await handler.fetch(request, opts);

    return enforceSsrResponseCacheControl({
      pathname: new URL(request.url).pathname,
      requestHeaders: request.headers,
      response,
    });
  },
});

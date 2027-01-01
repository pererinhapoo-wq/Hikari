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
    };
    const connectionString = bindings.HYPERDRIVE?.connectionString;
    const runtime = globalThis as typeof globalThis & {
      __hikariCore1HyperdriveConnectionString?: string;
      __hikariAdminDbEnabled?: string;
      __hikariAdminDatabaseUrl?: string;
    };
    runtime.__hikariCore1HyperdriveConnectionString = connectionString;
    // Cloudflare Worker bindings are not reliably exposed through process.env.
    // Inject only the dedicated Admin PostgreSQL settings; CORE 1 remains separate.
    runtime.__hikariAdminDbEnabled = bindings.HIKARI_ADMIN_DB_ENABLED;
    runtime.__hikariAdminDatabaseUrl = bindings.HIKARI_ADMIN_DATABASE_URL;
    setRuntimeDbSource(connectionString ? "neon" : "disabled");

    const response = await handler.fetch(request, opts);

    return enforceSsrResponseCacheControl({
      pathname: new URL(request.url).pathname,
      requestHeaders: request.headers,
      response,
    });
  },
});

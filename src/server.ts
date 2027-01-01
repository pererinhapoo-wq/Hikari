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
    };
    const connectionString = bindings.HYPERDRIVE?.connectionString;
    const runtime = globalThis as typeof globalThis & {
      __hikariCore1HyperdriveConnectionString?: string;
    };
    runtime.__hikariCore1HyperdriveConnectionString = connectionString;
    setRuntimeDbSource(connectionString ? "neon" : "disabled");

    const response = await handler.fetch(request, opts);

    return enforceSsrResponseCacheControl({
      pathname: new URL(request.url).pathname,
      requestHeaders: request.headers,
      response,
    });
  },
});

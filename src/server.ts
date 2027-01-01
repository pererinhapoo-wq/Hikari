import "./lib/cloudflare-env.server";
import handler, { createServerEntry } from "@tanstack/react-start/server-entry";

import { enforceSsrResponseCacheControl } from "./lib/ssr-cache-policy";

/**
 * Mantém o handler oficial do TanStack Start e aplica a política de cache
 * à resposta HTTP final antes de ela sair do Cloudflare Worker.
 */
export default createServerEntry({
  async fetch(request, opts) {
    const response = await handler.fetch(request, opts);

    return enforceSsrResponseCacheControl({
      pathname: new URL(request.url).pathname,
      requestHeaders: request.headers,
      response,
    });
  },
});

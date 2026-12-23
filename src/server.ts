import handler, { createServerEntry } from "@tanstack/react-start/server-entry";
import installPageTemplate from "../scripts/install-page.html?raw";

const APP_NAME = "HIKARI";
const EXTENSIONS_SCRIPT = "https://grok.com/grok-app-builder/extensions.js";
const encoder = new TextEncoder();

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

function requestHost(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-host");
  const candidate = (forwarded || new URL(request.url).host).split(",")[0]?.trim().toLowerCase() ?? "";
  return /^[a-z0-9.-]+(?::\d{1,5})?$/.test(candidate) ? candidate : new URL(request.url).host;
}

function manifestResponse(): Response {
  return Response.json({
    name: APP_NAME,
    short_name: APP_NAME,
    lang: "pt-BR",
    description: "Plataforma de streaming de animes com reprodutor moderno e catálogo independente.",
    id: "/",
    start_url: "/",
    scope: "/",
    display: "standalone",
    background_color: "#000000",
    theme_color: "#000000",
    icons: [
      { src: "/__grok/icon-180.png", sizes: "180x180", type: "image/png" },
      { src: "/__grok/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/__grok/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
    ],
  }, {
    headers: {
      "content-type": "application/manifest+json; charset=utf-8",
      "cache-control": "no-cache",
    },
  });
}

function installResponse(request: Request): Response {
  const url = new URL(request.url);
  url.searchParams.delete("install");
  url.searchParams.delete("platform");
  const html = installPageTemplate
    .replaceAll("{{APP_NAME}}", APP_NAME)
    .replaceAll("{{APP_URL}}", escapeHtml(url.pathname + url.search));
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-cache",
    },
  });
}

function injectHead(html: string, host: string): string {
  const title = html.match(/<title\b[^>]*>([^<]*)<\/title>/i)?.[1]?.trim() || APP_NAME;
  const tags: string[] = [];
  if (!html.includes('href="/__grok/manifest.webmanifest"')) {
    tags.push('<link rel="manifest" href="/__grok/manifest.webmanifest">');
  }
  if (!html.includes('href="/__grok/icon-180.png"')) {
    tags.push('<link rel="apple-touch-icon" href="/__grok/icon-180.png">');
  }
  if (!html.includes('name="apple-mobile-web-app-title"')) {
    tags.push(`<meta name="apple-mobile-web-app-title" content="${APP_NAME}">`);
  }
  if (!html.includes('name="apple-mobile-web-app-status-bar-style"')) {
    tags.push('<meta name="apple-mobile-web-app-status-bar-style" content="black">');
  }
  if (!html.includes('name="theme-color"')) {
    tags.push('<meta name="theme-color" content="#000000">');
  }

  const hasRouteOgImage = /<meta\b[^>]*property=["']og:image["'][^>]*content=["']https?:\/\//i.test(html);
  if (!hasRouteOgImage && !html.includes('property="og:image"')) {
    tags.push(`<meta property="og:title" content="${escapeHtml(title)}">`);
    tags.push(`<meta property="og:type" content="website">`);
    tags.push(`<meta property="og:image" content="https://${host}/og.jpg">`);
    tags.push('<meta property="og:image:width" content="1200">');
    tags.push('<meta property="og:image:height" content="630">');
    tags.push('<meta name="twitter:card" content="summary_large_image">');
    tags.push(`<meta name="twitter:title" content="${escapeHtml(title)}">`);
    tags.push(`<meta name="twitter:image" content="https://${host}/og.jpg">`);
  }
  if (!html.includes(EXTENSIONS_SCRIPT)) {
    tags.push(`<script src="${EXTENSIONS_SCRIPT}" defer></script>`);
  }
  if (tags.length === 0) return html;
  return html.replace(/<\/head>/i, `${tags.join("")}</head>`);
}

function injectHtmlResponse(response: Response, host: string): Response {
  if (!response.body) return response;
  const headers = new Headers(response.headers);
  headers.delete("content-length");

  let pending = "";
  let injected = false;
  const decoder = new TextDecoder();
  const transform = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      const text = decoder.decode(chunk, { stream: true });
      if (injected) {
        controller.enqueue(encoder.encode(text));
        return;
      }
      pending += text;
      const closeIndex = pending.search(/<\/head>/i);
      if (closeIndex < 0) return;
      const closeLength = pending.slice(closeIndex).match(/^<\/head>/i)?.[0].length ?? 7;
      const before = pending.slice(0, closeIndex + closeLength);
      const after = pending.slice(closeIndex + closeLength);
      controller.enqueue(encoder.encode(injectHead(before, host) + after));
      pending = "";
      injected = true;
    },
    flush(controller) {
      const tail = decoder.decode();
      if (injected) {
        if (tail) controller.enqueue(encoder.encode(tail));
        return;
      }
      controller.enqueue(encoder.encode(injectHead(pending + tail, host)));
      pending = "";
    },
  });

  return new Response(response.body.pipeThrough(transform), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export default createServerEntry({
  async fetch(request, opts) {
    const url = new URL(request.url);
    if (request.method.toUpperCase() === "GET") {
      if (url.pathname === "/__grok/manifest.webmanifest" || url.pathname === "/__grok/manifest.json") {
        return manifestResponse();
      }
      if ((url.searchParams.get("install") === "1" || url.searchParams.get("install") === "true") &&
          url.searchParams.get("platform")?.toLowerCase() === "ios" &&
          request.headers.get("accept")?.includes("text/html")) {
        return installResponse(request);
      }
    }

    const response = await handler.fetch(request, opts);
    const contentType = response.headers.get("content-type") ?? "";
    const path = url.pathname;
    const isDocument = !path.startsWith("/__grok/") &&
      !path.startsWith("/api/") &&
      !path.startsWith("/@") &&
      !/\.[a-z0-9]+$/i.test(path);
    if (request.method.toUpperCase() !== "GET" || !isDocument ||
        !contentType.includes("text/html") || response.headers.has("content-encoding")) {
      return response;
    }
    return injectHtmlResponse(response, requestHost(request));
  },
});

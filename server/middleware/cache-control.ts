import { enforceSsrResponseCacheControl } from "../../src/lib/ssr-cache-policy";

export default async function cacheControlMiddleware(
  event: { url: URL; req: { method: string; headers: Headers } },
  next: () => unknown | Promise<unknown>,
): Promise<unknown> {
  const method = (event.req.method ?? "GET").toUpperCase();
  if (method !== "GET") {
    return next();
  }

  const path = event.url.pathname;
  const res = await next();

  if (res instanceof Response) {
    return enforceSsrResponseCacheControl({
      pathname: path,
      requestHeaders: event.req.headers,
      response: res,
    });
  }

  return res;
}


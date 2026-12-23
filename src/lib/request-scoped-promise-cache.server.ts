import { getCurrentRequestSafe } from "./ssr-cache-headers.server";

/**
 * Coalesces identical async work only inside the same HTTP request.
 *
 * A module-level Map<string, Promise<...>> can accidentally make a later
 * Cloudflare Worker request await a Promise created by an earlier request.
 * Workers intentionally drop continuations belonging to an ended request.
 * Keep the in-flight map in a WeakMap keyed by the current Request instead.
 */
export class RequestScopedPromiseCache<T> {
  private requests = new WeakMap<Request, Map<string, Promise<T>>>();

  private resolveRequest(request?: Request | null): Request | null {
    return request === undefined ? getCurrentRequestSafe() : request;
  }

  private getRequestMap(
    request: Request,
    create: boolean,
  ): Map<string, Promise<T>> | undefined {
    let entries = this.requests.get(request);
    if (!entries && create) {
      entries = new Map<string, Promise<T>>();
      this.requests.set(request, entries);
    }
    return entries;
  }

  get(key: string, request?: Request | null): Promise<T> | undefined {
    const current = this.resolveRequest(request);
    return current ? this.getRequestMap(current, false)?.get(key) : undefined;
  }

  set(key: string, promise: Promise<T>, request?: Request | null): void {
    const current = this.resolveRequest(request);
    if (!current) return;
    this.getRequestMap(current, true)!.set(key, promise);
  }

  delete(key: string, request?: Request | null): void {
    const current = this.resolveRequest(request);
    if (!current) return;
    this.getRequestMap(current, false)?.delete(key);
  }

  deletePrefix(prefix: string, request?: Request | null): void {
    const current = this.resolveRequest(request);
    if (!current) return;
    const entries = this.getRequestMap(current, false);
    if (!entries) return;
    for (const key of entries.keys()) {
      if (key.startsWith(prefix)) entries.delete(key);
    }
  }

  clear(): void {
    this.requests = new WeakMap<Request, Map<string, Promise<T>>>();
  }
}

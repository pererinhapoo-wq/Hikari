import { describe, expect, it } from "vitest";
import { RequestScopedPromiseCache } from "./request-scoped-promise-cache.server";

describe("RequestScopedPromiseCache", () => {
  it("does not share a pending promise between different HTTP requests", () => {
    const cache = new RequestScopedPromiseCache<string>();
    const requestA = new Request("https://hikari.test/a");
    const requestB = new Request("https://hikari.test/b");
    const promiseA = Promise.resolve("request-a");
    const promiseB = Promise.resolve("request-b");

    cache.set("home", promiseA, requestA);
    cache.set("home", promiseB, requestB);

    expect(cache.get("home", requestA)).toBe(promiseA);
    expect(cache.get("home", requestB)).toBe(promiseB);
  });

  it("supports same-request deduplication and prefix invalidation", () => {
    const cache = new RequestScopedPromiseCache<string>();
    const request = new Request("https://hikari.test/");
    const first = Promise.resolve("first");
    const second = Promise.resolve("second");

    cache.set("home:episodes", first, request);
    cache.set("home:hero", second, request);

    expect(cache.get("home:episodes", request)).toBe(first);
    expect(cache.get("home:hero", request)).toBe(second);

    cache.deletePrefix("home:", request);

    expect(cache.get("home:episodes", request)).toBeUndefined();
    expect(cache.get("home:hero", request)).toBeUndefined();
  });

  it("clear invalidates request maps without needing to enumerate requests", () => {
    const cache = new RequestScopedPromiseCache<string>();
    const request = new Request("https://hikari.test/");
    const promise = Promise.resolve("value");

    cache.set("key", promise, request);
    cache.clear();

    expect(cache.get("key", request)).toBeUndefined();
  });
});

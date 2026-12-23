import { describe, expect, it, vi } from "vitest";
import { withRequestAuthScope } from "../../src/lib/auth/request-auth-scope.server";

describe("withRequestAuthScope", () => {
  it("keeps concurrent requests on separate databases and auth instances", async () => {
    let nextId = 0;
    const closed: number[] = [];
    const seen: number[] = [];

    const runRequest = () =>
      withRequestAuthScope({
        createDatabase: () => {
          const id = ++nextId;
          return {
            database: { id },
            close: async () => {
              closed.push(id);
            },
          };
        },
        createAuth: (database: { id: number }) => ({ databaseId: database.id }),
        fallbackAuth: { databaseId: 0 },
        run: async (auth: { databaseId: number }) => {
          await Promise.resolve();
          seen.push(auth.databaseId);
          return auth.databaseId;
        },
      });

    const results = await Promise.all([runRequest(), runRequest(), runRequest()]);

    expect(results).toEqual([1, 2, 3]);
    expect(seen).toEqual(expect.arrayContaining([1, 2, 3]));
    expect(closed).toEqual(expect.arrayContaining([1, 2, 3]));
    expect(new Set(closed).size).toBe(3);
  });

  it("does not close the database before the async operation settles", async () => {
    let finish!: () => void;
    const operation = new Promise<string>((resolve) => {
      finish = () => resolve("completed");
    });
    const close = vi.fn(async () => {});

    const resultPromise = withRequestAuthScope({
      createDatabase: () => ({ database: {}, close }),
      createAuth: () => ({ scoped: true }),
      fallbackAuth: { scoped: false },
      run: async () => operation,
    });

    await Promise.resolve();
    expect(close).not.toHaveBeenCalled();

    finish();
    await expect(resultPromise).resolves.toBe("completed");
    expect(close).toHaveBeenCalledOnce();
  });

  it("closes the request database when the operation rejects", async () => {
    const close = vi.fn(async () => {});
    const failure = new Error("operation failed");

    await expect(
      withRequestAuthScope({
        createDatabase: () => ({ database: {}, close }),
        createAuth: () => ({}),
        fallbackAuth: {},
        run: async () => {
          throw failure;
        },
      }),
    ).rejects.toBe(failure);

    expect(close).toHaveBeenCalledOnce();
  });

  it("uses the shared Preview auth instance when no request database is needed", async () => {
    const fallbackAuth = { shared: true };
    const createAuth = vi.fn();
    const close = vi.fn(async () => {});
    const run = vi.fn(async (auth: typeof fallbackAuth) => auth.shared);

    await expect(
      withRequestAuthScope({
        createDatabase: () => null,
        createAuth,
        fallbackAuth,
        run,
      }),
    ).resolves.toBe(true);

    expect(run).toHaveBeenCalledWith(fallbackAuth);
    expect(createAuth).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
  });
});

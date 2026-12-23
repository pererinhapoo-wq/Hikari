import { exports } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";

type TestWorker = {
  fetch(request: Request): Promise<Response>;
};

const worker = exports.default as TestWorker;

beforeAll(async () => {
  const response = await worker.fetch(
    new Request("http://localhost:8080/__test/migrate"),
  );

  if (!response.ok) {
    throw new Error(
      `Temporary Better Auth schema migration failed: ${await response.text()}`,
    );
  }

  expect(await response.json()).toMatchObject({ ok: true });
});

const query = async (requestId: string) => {
  const response = await worker.fetch(
    new Request(
      `http://localhost:8080/__test/db-query?request=${requestId}`,
    ),
  );
  expect(response.status).toBe(200);
  return response.json();
};


const createValidSessionCookie = async () => {
  const response = await worker.fetch(
    new Request("http://localhost:8080/api/auth/__test/create-valid-session"),
  );
  expect(response.status).toBe(200);

  const setCookie = response.headers.get("set-cookie");
  expect(setCookie).toContain("__Host-grok-auth.session_token=");

  return setCookie!.split(";")[0];
};

const getSessionWithCookie = (cookie: string) =>
  worker.fetch(
    new Request("http://localhost:8080/api/auth/get-session", {
      headers: { cookie },
    }),
  );

it("loads a valid session through the request-scoped Better Auth handler", async () => {
  const cookie = await createValidSessionCookie();
  const response = await getSessionWithCookie(cookie);

  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body).not.toBeNull();
  expect(body.user.email).toMatch(/^auth-context-.*@example\.test$/);
  expect(body.session.userId).toBe(body.user.id);
});

it("loads eight concurrent valid sessions through the request-scoped Better Auth handler", async () => {
  const cookie = await createValidSessionCookie();
  const responses = await Promise.all(
    Array.from({ length: 8 }, () => getSessionWithCookie(cookie)),
  );

  expect(responses.map((response) => response.status)).toEqual(
    Array.from({ length: 8 }, () => 200),
  );

  const bodies = await Promise.all(responses.map((response) => response.json()));
  expect(bodies.every((body) => body?.user?.email?.endsWith("@example.test"))).toBe(true);
});

it("serves concurrent session lookups through one module-scoped pg.Pool", async () => {
  const requests = Array.from({ length: 8 }, (_, index) =>
    worker.fetch(
      new Request(
        `http://localhost:8080/api/auth/get-session?request=${index}`,
        {
          headers: {
            cookie:
              "__Host-grok-auth.session_token=invalid-test-session-token",
          },
        },
      ),
    ),
  );

  const responses = await Promise.all(requests);

  expect(responses.map((response) => response.status)).toEqual(
    Array.from({ length: 8 }, () => 200),
  );

  const bodies = await Promise.all(
    responses.map((response) => response.json()),
  );
  expect(bodies).toEqual(Array.from({ length: 8 }, () => null));
});


const getSessionThroughTanStackRoute = (cookie: string) =>
  worker.fetch(
    new Request("http://localhost:8080/__test/route-get-session", {
      headers: { cookie },
    }),
  );

it("loads a valid session through the TanStack Start auth GET handler", async () => {
  const cookie = await createValidSessionCookie();
  const response = await getSessionThroughTanStackRoute(cookie);

  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body).not.toBeNull();
  expect(body.user.email).toMatch(/^auth-context-.*@example[.]test$/);
  expect(body.session.userId).toBe(body.user.id);
});

it("loads eight concurrent valid sessions through the TanStack Start auth GET handler", async () => {
  const cookie = await createValidSessionCookie();
  const responses = await Promise.all(
    Array.from({ length: 8 }, () => getSessionThroughTanStackRoute(cookie)),
  );

  expect(responses.map((response) => response.status)).toEqual(
    Array.from({ length: 8 }, () => 200),
  );

  const bodies = await Promise.all(responses.map((response) => response.json()));
  expect(bodies.every((body) => body?.user?.email?.endsWith("@example.test"))).toBe(true);
});

it("completes one PostgreSQL query with a per-request pg.Client", async () => {
  await expect(query("single")).resolves.toEqual({
    ok: true,
    requestId: "single",
    closeError: "This socket has been closed.",
  });
});

it("completes eight sequential PostgreSQL requests with separate pg.Client instances", async () => {
  const results = [];
  for (let index = 0; index < 8; index += 1) {
    results.push(await query(`sequential-${index}`));
  }

  expect(results).toEqual(
    Array.from({ length: 8 }, (_, index) => ({
      ok: true,
      requestId: `sequential-${index}`,
      closeError: "This socket has been closed.",
    })),
  );
});

it("completes eight concurrent PostgreSQL requests with separate pg.Client instances", async () => {
  const ids = Array.from({ length: 8 }, (_, index) => `parallel-${index}`);
  const results = await Promise.all(ids.map((id) => query(id)));

  expect(results).toEqual(ids.map((requestId) => ({
    ok: true,
    requestId,
    closeError: "This socket has been closed.",
  })));
});

const requestPoolQuery = async (requestId: string) => {
  const response = await worker.fetch(
    new Request(`http://localhost:8080/__test/request-pool-query?request=${requestId}`),
  );
  expect(response.status).toBe(200);
  return response.json();
};

const poolQuery = async (requestId: string) => {
  const response = await worker.fetch(
    new Request(`http://localhost:8080/__test/pool-query?request=${requestId}`),
  );
  expect(response.status).toBe(200);
  return response.json();
};

const poolRequest = (requestId: string) =>
  worker.fetch(
    new Request(
      `http://localhost:8080/__test/pool-query?request=${requestId}`,
    ),
  );

const observeModulePool = async (requestId: string) => {
  try {
    const response = await poolRequest(requestId);
    return { kind: "response" as const, status: response.status };
  } catch (error) {
    return {
      kind: "rejected" as const,
      message: error instanceof Error ? error.message : String(error),
    };
  }
};

const expectKnownModulePoolFailure = (result: Awaited<ReturnType<typeof observeModulePool>>) => {
  if (result.kind === "response") {
    expect(result.status).toBe(500);
  } else {
    expect(result.message).toMatch(/Workers runtime canceled this request/);
  }
};

it("records the known failure for one query through the module-scoped pg.Pool", async () => {
  expectKnownModulePoolFailure(await observeModulePool("pool-single"));
});

it("records the known failure for sequential queries through the module-scoped pg.Pool", async () => {
  const results = [];
  for (let index = 0; index < 8; index += 1) {
    results.push(await observeModulePool(`pool-sequential-${index}`));
  }
  expect(results.some((result) =>
    result.kind === "rejected" ||
    (result.kind === "response" && result.status === 500),
  )).toBe(true);
});

it("records the known failure for concurrent queries through the module-scoped pg.Pool", async () => {
  const ids = Array.from({ length: 8 }, (_, index) => `pool-parallel-${index}`);
  const results = await Promise.all(ids.map((id) => observeModulePool(id)));
  expect(results.some((result) =>
    result.kind === "rejected" ||
    (result.kind === "response" && result.status === 500),
  )).toBe(true);
});

it("completes one query through a pg.Pool created inside the request", async () => {
  await expect(requestPoolQuery("request-pool-single")).resolves.toEqual({
    ok: true,
    requestId: "request-pool-single",
  });
});

it("completes eight sequential queries through request-scoped pg.Pool instances", async () => {
  const results = [];
  for (let index = 0; index < 8; index += 1) {
    results.push(await requestPoolQuery(`request-pool-sequential-${index}`));
  }

  expect(results).toEqual(
    Array.from({ length: 8 }, (_, index) => ({
      ok: true,
      requestId: `request-pool-sequential-${index}`,
    })),
  );
});

it("completes eight concurrent queries through request-scoped pg.Pool instances", async () => {
  const ids = Array.from({ length: 8 }, (_, index) => `request-pool-parallel-${index}`);
  const results = await Promise.all(ids.map((id) => requestPoolQuery(id)));

  expect(results).toEqual(ids.map((requestId) => ({
    ok: true,
    requestId,
  })));
});

it("completes one PostgreSQL query through the module-scoped Better Auth pool", async () => {
  await expect(poolQuery("pool-single")).resolves.toEqual({
    ok: true,
    requestId: "pool-single",
  });
});

it("completes eight sequential queries through the module-scoped Better Auth pool", async () => {
  const results = [];
  for (let index = 0; index < 8; index += 1) {
    results.push(await poolQuery(`pool-sequential-${index}`));
  }

  expect(results).toEqual(
    Array.from({ length: 8 }, (_, index) => ({
      ok: true,
      requestId: `pool-sequential-${index}`,
    })),
  );
});

it("completes eight concurrent queries through the module-scoped Better Auth pool", async () => {
  const ids = Array.from({ length: 8 }, (_, index) => `pool-parallel-${index}`);
  const results = await Promise.all(ids.map((id) => poolQuery(id)));

  expect(results).toEqual(ids.map((requestId) => ({
    ok: true,
    requestId,
  })));
});

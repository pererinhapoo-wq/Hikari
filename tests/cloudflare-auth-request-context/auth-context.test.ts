import { exports } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import { handleAuthGetRequest } from "../../src/routes/api/auth/$";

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

it("serves concurrent session lookups through the request-scoped Better Auth handler", async () => {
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


const simulateOAuthCallback = async () => {
  const callbackRequest = new Request(
    "https://hikari.test/api/auth/oauth2/callback/grok-google",
  );

  return handleAuthGetRequest(callbackRequest, {
    handler: async () => {
      const databaseResponse = await requestPoolQuery("oauth-callback");
      expect(databaseResponse).toMatchObject({
        ok: true,
        requestId: "oauth-callback",
      });

      return new Response(null, {
        status: 302,
        headers: [
          ["Location", "https://hikari.test/"],
          ["Set-Cookie", "__Host-grok-auth.session_token=simulated-oauth-session; Path=/; Secure; HttpOnly; SameSite=Lax"],
        ],
      });
    },
  });
};

it("preserves OAuth callback redirect and session cookies after request pool closure", async () => {
  const response = await simulateOAuthCallback();

  expect(response.status).toBe(302);
  expect(response.headers.get("location")).toBe("https://hikari.test/");
  const cookies = response.headers.getSetCookie();
  expect(cookies.some((cookie) =>
    cookie.includes("__Host-grok-auth.session_token=simulated-oauth-session"),
  )).toBe(true);
  expect(cookies.some((cookie) =>
    cookie.includes("__Host-grok-auth.signed_out=") ||
    cookie.includes("signed_out="),
  )).toBe(true);
});

it("preserves OAuth callback redirects and cookies for eight concurrent requests", async () => {
  const responses = await Promise.all(
    Array.from({ length: 8 }, () => simulateOAuthCallback()),
  );

  expect(responses.map((response) => response.status)).toEqual(
    Array.from({ length: 8 }, () => 302),
  );
  expect(responses.every((response) =>
    response.headers.get("location") === "https://hikari.test/",
  )).toBe(true);
  expect(responses.every((response) =>
    response.headers.getSetCookie().some((cookie) =>
      cookie.includes("__Host-grok-auth.session_token=simulated-oauth-session"),
    ),
  )).toBe(true);
});

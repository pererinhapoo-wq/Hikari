import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { AdminAuthError } from "./auth/admin.server.ts";
import { CrossSiteRequestError } from "./auth/isolation.server.ts";
import {
  createTursoCheckPostHandler,
  handleTursoCheckMethodNotAllowed,
  resetTursoCheckRateLimitForTests,
} from "./turso-check-temp.server.ts";

afterEach(() => {
  resetTursoCheckRateLimitForTests();
});

function buildRequest(init?: {
  method?: string;
  url?: string;
  headers?: Record<string, string>;
  body?: string;
}): Request {
  return new Request(init?.url ?? "https://hikaritv.cc.cd/api/admin/turso-check", {
    method: init?.method ?? "POST",
    headers: {
      host: "hikaritv.cc.cd",
      origin: "https://hikaritv.cc.cd",
      "sec-fetch-site": "same-origin",
      ...(init?.headers ?? {}),
    },
    ...(init?.body !== undefined ? { body: init.body } : {}),
  });
}

test("rejects anonymous requests with 401 and Cache-Control: no-store", async () => {
  let pingCalled = false;
  const handler = createTursoCheckPostHandler({
    checkSameSite: () => {},
    verifyAdmin: async () => {
      throw new AdminAuthError("Não autenticado.", 401);
    },
    runPing: async () => {
      pingCalled = true;
      return { ok: true, status: "ok", latencyMs: 12, selectResult: 1 };
    },
  });

  const res = await handler(buildRequest());
  assert.equal(res.status, 401);
  assert.ok(res.headers.get("cache-control")?.includes("no-store"));
  assert.equal(pingCalled, false);
});

test("rejects non-admin authenticated users with 403 and does not execute pingTurso", async () => {
  let pingCalled = false;
  const handler = createTursoCheckPostHandler({
    checkSameSite: () => {},
    verifyAdmin: async () => {
      throw new AdminAuthError("Acesso proibido.", 403);
    },
    runPing: async () => {
      pingCalled = true;
      return { ok: true, status: "ok", latencyMs: 12, selectResult: 1 };
    },
  });

  const res = await handler(buildRequest());
  assert.equal(res.status, 403);
  assert.ok(res.headers.get("cache-control")?.includes("no-store"));
  assert.equal(pingCalled, false);
});

test("blocks cross-site or mismatched Origin CSRF requests with 403", async () => {
  let adminCalled = false;
  const handler = createTursoCheckPostHandler({
    checkSameSite: () => {
      throw new CrossSiteRequestError();
    },
    verifyAdmin: async () => {
      adminCalled = true;
      return { id: "admin-1", email: "admin@hikari.test" };
    },
    runPing: async () => ({ ok: true, status: "ok", latencyMs: 5, selectResult: 1 }),
  });

  const resCross = await handler(
    buildRequest({
      headers: {
        "sec-fetch-site": "cross-site",
        origin: "https://evil.example",
      },
    }),
  );
  assert.equal(resCross.status, 403);
  assert.equal(adminCalled, false);

  const handlerOriginMismatch = createTursoCheckPostHandler({
    checkSameSite: () => {},
    verifyAdmin: async () => ({ id: "admin-1", email: "admin@hikari.test" }),
    runPing: async () => ({ ok: true, status: "ok", latencyMs: 5, selectResult: 1 }),
  });

  const resBadOrigin = await handlerOriginMismatch(
    buildRequest({
      headers: {
        origin: "https://evil.example",
        "sec-fetch-site": "same-origin",
      },
    }),
  );
  assert.equal(resBadOrigin.status, 403);
  assert.ok(resBadOrigin.headers.get("cache-control")?.includes("no-store"));
});

test("rejects client-supplied credentials, SQL, or query parameters with 400", async () => {
  let pingCalled = false;
  const handler = createTursoCheckPostHandler({
    checkSameSite: () => {},
    verifyAdmin: async () => ({ id: "admin-1", email: "admin@hikari.test" }),
    runPing: async () => {
      pingCalled = true;
      return { ok: true, status: "ok", latencyMs: 5, selectResult: 1 };
    },
  });

  const resQuery = await handler(
    buildRequest({
      url: "https://hikaritv.cc.cd/api/admin/turso-check?sql=SELECT+2",
    }),
  );
  assert.equal(resQuery.status, 400);

  const resBody = await handler(
    buildRequest({
      body: JSON.stringify({
        TURSO_DATABASE_URL: "libsql://attacker.turso.io",
        TURSO_AUTH_TOKEN: "forged",
        sql: "DROP TABLE x",
      }),
    }),
  );
  assert.equal(resBody.status, 400);
  assert.equal(pingCalled, false);
});

test("returns sanitized payload without exposing credentials, URLs, or raw driver messages", async () => {
  const handlerSuccess = createTursoCheckPostHandler({
    checkSameSite: () => {},
    verifyAdmin: async () => ({ id: "admin-1", email: "admin@hikari.test" }),
    runPing: async () => ({
      ok: true,
      status: "ok",
      latencyMs: 42,
      selectResult: 1,
    }),
  });

  const resOk = await handlerSuccess(buildRequest({ body: "{}" }));
  assert.equal(resOk.status, 200);
  assert.ok(resOk.headers.get("cache-control")?.includes("no-store"));
  const bodyOk = (await resOk.json()) as Record<string, unknown>;
  assert.equal(bodyOk.ok, true);
  assert.equal(bodyOk.status, "ok");
  assert.equal(bodyOk.latencyMs, 42);
  assert.equal(bodyOk.selectResult, 1);

  resetTursoCheckRateLimitForTests();

  const handlerFail = createTursoCheckPostHandler({
    checkSameSite: () => {},
    verifyAdmin: async () => ({ id: "admin-1", email: "admin@hikari.test" }),
    runPing: async () => ({
      ok: false,
      status: "unauthorized",
      latencyMs: 31,
      errorCode: "SERVER_ERROR",
      errorMessage: "RAW_DRIVER_DETAIL libsql://secret.turso.io Bearer eyJabc123",
    }),
  });

  const resFail = await handlerFail(buildRequest());
  assert.equal(resFail.status, 200);
  const rawText = await resFail.text();
  assert.ok(!rawText.includes("RAW_DRIVER_DETAIL"));
  assert.ok(!rawText.includes("secret.turso.io"));
  assert.ok(!rawText.includes("eyJabc123"));
  assert.ok(!rawText.includes("errorMessage"));
  const bodyFail = JSON.parse(rawText) as Record<string, unknown>;
  assert.equal(bodyFail.ok, false);
  assert.equal(bodyFail.status, "unauthorized");
  assert.equal(bodyFail.reason, "authentication_rejected");
});

test("enforces per-admin cooldown and window rate limiting with 429", async () => {
  let tick = 100_000;
  const handler = createTursoCheckPostHandler({
    checkSameSite: () => {},
    verifyAdmin: async () => ({ id: "admin-rl", email: "admin@hikari.test" }),
    runPing: async () => ({ ok: true, status: "ok", latencyMs: 10, selectResult: 1 }),
    now: () => tick,
    redisClientOverride: null,
  });

  const res1 = await handler(buildRequest());
  assert.equal(res1.status, 200);

  // Immediate repeat within 3s cooldown -> 429
  tick += 1000;
  const resCooldown = await handler(buildRequest());
  assert.equal(resCooldown.status, 429);
  assert.ok(resCooldown.headers.get("retry-after"));
  assert.ok(resCooldown.headers.get("cache-control")?.includes("no-store"));

  // Space out past cooldown until max 5 in 60s window is reached
  for (let i = 0; i < 4; i++) {
    tick += 4000;
    const resAllowed = await handler(buildRequest());
    assert.equal(resAllowed.status, 200);
  }

  // 6th call within 60s window -> 429
  tick += 4000;
  const resWindowExceeded = await handler(buildRequest());
  assert.equal(resWindowExceeded.status, 429);
});

test("GET handler returns 405 Method Not Allowed with Cache-Control: no-store", async () => {
  const res = handleTursoCheckMethodNotAllowed();
  assert.equal(res.status, 405);
  assert.equal(res.headers.get("allow"), "POST");
  assert.ok(res.headers.get("cache-control")?.includes("no-store"));
});

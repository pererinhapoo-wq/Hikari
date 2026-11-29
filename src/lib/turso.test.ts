import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import type { Client, ResultSet } from "@libsql/client/web";
import {
  TURSO_MAX_TIMEOUT_MS,
  TursoError,
  executeTursoQuery,
  getTursoClient,
  getTursoConfigStatus,
  isTursoConfigured,
  pingTurso,
  readTursoConfig,
  requireTursoClient,
  resetTursoClientForTests,
  resolveTursoTimeoutMs,
  sanitizeTursoErrorMessage,
} from "./turso.ts";

afterEach(() => {
  resetTursoClientForTests();
});

test("readTursoConfig validates missing, malformed, and valid credentials", () => {
  assert.deepEqual(readTursoConfig({}), {
    configured: false,
    reason: "missing_both",
  });

  assert.deepEqual(
    readTursoConfig({ TURSO_DATABASE_URL: "libsql://hikari-db.turso.io" }),
    { configured: false, reason: "missing_token" },
  );

  assert.deepEqual(
    readTursoConfig({ TURSO_AUTH_TOKEN: "secret-token-value" }),
    { configured: false, reason: "missing_url" },
  );

  assert.deepEqual(
    readTursoConfig({
      TURSO_DATABASE_URL: "not-a-valid-url",
      TURSO_AUTH_TOKEN: "secret-token-value",
    }),
    { configured: false, reason: "invalid_url" },
  );

  assert.deepEqual(
    readTursoConfig({
      TURSO_DATABASE_URL: "file:/tmp/local.db",
      TURSO_AUTH_TOKEN: "secret-token-value",
    }),
    {
      configured: false,
      reason: "unsupported_protocol",
      protocol: "file:",
    },
  );

  const validLibsql = readTursoConfig({
    TURSO_DATABASE_URL: "libsql://hikari-main-test.turso.io",
    TURSO_AUTH_TOKEN: "token-123",
  });
  assert.equal(validLibsql.configured, true);
  assert.equal(validLibsql.reason, "ok");
  assert.equal(validLibsql.protocol, "libsql:");
  assert.ok(validLibsql.hostHash && validLibsql.hostHash.length === 12);

  const validHttps = readTursoConfig({
    TURSO_DATABASE_URL: "https://hikari-main-test.turso.io",
    TURSO_AUTH_TOKEN: "token-123",
  });
  assert.equal(validHttps.configured, true);
  assert.equal(validHttps.protocol, "https:");
});

test("getTursoClient returns null when unconfigured and requireTursoClient throws explicitly", () => {
  const client = getTursoClient({ envOverride: {} });
  assert.equal(client, null);
  assert.equal(isTursoConfigured({}), false);

  assert.throws(
    () => requireTursoClient({ envOverride: {} }),
    (err: unknown) =>
      err instanceof TursoError &&
      err.code === "CONFIG_ERROR" &&
      err.reason === "missing_both",
  );
});

test("getTursoClient initializes valid libsql/https client without exposing token in status", () => {
  const env = {
    TURSO_DATABASE_URL: "libsql://hikari-main-test.turso.io",
    TURSO_AUTH_TOKEN: "super-secret-jwt-token-value",
  };
  const client = getTursoClient({ envOverride: env });
  assert.ok(client !== null);
  assert.equal(client.protocol, "http");

  const status = getTursoConfigStatus(env);
  const serialized = JSON.stringify(status);
  assert.equal(status.configured, true);
  assert.ok(!serialized.includes("super-secret-jwt-token-value"));
  assert.ok(!serialized.includes("hikari-main-test.turso.io"));
});

test("pingTurso handles missing credentials cleanly without throwing", async () => {
  const result = await pingTurso({ envOverride: {} });
  assert.equal(result.ok, false);
  assert.equal(result.status, "unconfigured");
  assert.equal(result.reason, "missing_both");
});

test("pingTurso detects unauthorized / invalid token errors", async () => {
  const fakeUnauthorizedClient = {
    protocol: "http",
    closed: false,
    close: () => {},
    execute: async () => {
      const err = new Error("HTTP status 401 Unauthorized: invalid token");
      (err as Error & { code?: string }).code = "SERVER_ERROR";
      throw err;
    },
  } as unknown as Client;

  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    const result = await pingTurso({ clientOverride: fakeUnauthorizedClient });
    assert.equal(result.ok, false);
    assert.equal(result.status, "unauthorized");
  } finally {
    console.warn = originalWarn;
  }
});

test("pingTurso detects connection failures cleanly", async () => {
  const fakeFailingClient = {
    protocol: "http",
    closed: false,
    close: () => {},
    execute: async () => {
      throw new Error("fetch failed: ECONNREFUSED 127.0.0.1:443");
    },
  } as unknown as Client;

  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    const result = await pingTurso({ clientOverride: fakeFailingClient });
    assert.equal(result.ok, false);
    assert.equal(result.status, "connection_error");
  } finally {
    console.warn = originalWarn;
  }
});

test("executeTursoQuery and pingTurso enforce timeout cleanly", async () => {
  const slowClient = {
    protocol: "http",
    closed: false,
    close: () => {},
    execute: async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      return {
        columns: ["ok"],
        columnTypes: ["INTEGER"],
        rows: [{ ok: 1 }],
        rowsAffected: 0,
        lastInsertRowid: undefined,
        toJSON: () => ({}),
      } as unknown as ResultSet;
    },
  } as unknown as Client;

  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    const result = await pingTurso({
      clientOverride: slowClient,
      timeoutMs: 30,
    });
    assert.equal(result.ok, false);
    assert.equal(result.status, "timeout");

    await assert.rejects(
      executeTursoQuery("SELECT 1", [], {
        clientOverride: slowClient,
        timeoutMs: 30,
      }),
      (err: unknown) => err instanceof TursoError && err.code === "timeout",
    );
  } finally {
    console.warn = originalWarn;
  }
});

test("pingTurso returns ok when SELECT 1 succeeds", async () => {
  const okClient = {
    protocol: "http",
    closed: false,
    close: () => {},
    execute: async () =>
      ({
        columns: ["ok"],
        columnTypes: ["INTEGER"],
        rows: [{ ok: 1 }],
        rowsAffected: 0,
        lastInsertRowid: undefined,
        toJSON: () => ({}),
      }) as unknown as ResultSet,
  } as unknown as Client;

  const result = await pingTurso({ clientOverride: okClient });
  assert.equal(result.ok, true);
  assert.equal(result.status, "ok");
  assert.equal(result.selectResult, 1);
});

test("resolveTursoTimeoutMs caps timeout to 2500ms and pingTurso rejects unexpected SELECT 1 values", async () => {
  assert.equal(resolveTursoTimeoutMs(undefined), 2500);
  assert.equal(resolveTursoTimeoutMs(10000), TURSO_MAX_TIMEOUT_MS);
  assert.equal(resolveTursoTimeoutMs(1200), 1200);

  const badRowClient = {
    protocol: "http",
    closed: false,
    close: () => {},
    execute: async () =>
      ({
        columns: ["ok"],
        columnTypes: ["INTEGER"],
        rows: [{ ok: 0 }],
        rowsAffected: 0,
        lastInsertRowid: undefined,
        toJSON: () => ({}),
      }) as unknown as ResultSet,
  } as unknown as Client;

  const badResult = await pingTurso({ clientOverride: badRowClient });
  assert.equal(badResult.ok, false);
  assert.equal(badResult.status, "connection_error");

  const causeUnauthorizedClient = {
    protocol: "http",
    closed: false,
    close: () => {},
    execute: async () => {
      const err = new Error("Upstream server rejected request") as Error & {
        code?: string;
        cause?: { status?: number };
      };
      err.code = "SERVER_ERROR";
      err.cause = { status: 403 };
      throw err;
    },
  } as unknown as Client;

  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    const authResult = await pingTurso({ clientOverride: causeUnauthorizedClient });
    assert.equal(authResult.ok, false);
    assert.equal(authResult.status, "unauthorized");
  } finally {
    console.warn = originalWarn;
  }
});

test("sanitizeTursoErrorMessage redacts URLs, tokens, JWTs, Bearer headers, and emails", () => {
  const secretUrl = "libsql://secret-db-org.turso.io";
  const secretToken = "eyJhbGciOiJFZERTQSJ9.eyJqdGkiOiJ0ZXN0In0.sig123456";
  const rawErr = new Error(
    `Request to ${secretUrl} failed with Bearer ${secretToken} for admin@hikari.test token=${secretToken}`,
  );

  const sanitized = sanitizeTursoErrorMessage(rawErr, {
    url: secretUrl,
    authToken: secretToken,
  });

  assert.ok(!sanitized.errorMessage.includes("secret-db-org.turso.io"));
  assert.ok(!sanitized.errorMessage.includes(secretToken));
  assert.ok(!sanitized.errorMessage.includes("admin@hikari.test"));
  assert.ok(sanitized.errorMessage.includes("[REDACTED]"));
});

test("Turso module is strictly isolated from Neon (db.ts) and DATABASE_URL", () => {
  const tursoSource = readFileSync(
    join(process.cwd(), "src", "lib", "turso.ts"),
    "utf8",
  );
  assert.ok(!/\bDATABASE_URL\b/.test(tursoSource));
  assert.ok(!tursoSource.includes("@/lib/db"));
  assert.ok(!tursoSource.includes("./db"));
  assert.ok(!/\bSUPABASE_DB_URL\b/.test(tursoSource));
});

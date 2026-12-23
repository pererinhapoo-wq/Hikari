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

it("serves concurrent session lookups through one module-scoped pg.Pool", async () => {
  const requests = Array.from({ length: 8 }, (_, index) =>
    worker.fetch(
      new Request(
        `http://localhost:8080/api/auth/get-session?request=${index}`,
        {
          headers: {
            // Forces the session lookup path while avoiding real user data.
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

it("keeps concurrent and sequential PostgreSQL queries isolated per request", async () => {
  const queryUrl = (requestId: string) =>
    new Request(
      `http://localhost:8080/__test/db-query?request=${requestId}`,
    );

  const concurrentIds = Array.from({ length: 8 }, (_, index) =>
    `parallel-${index}`,
  );
  const concurrentResponses = await Promise.all(
    concurrentIds.map((id) => worker.fetch(queryUrl(id))),
  );

  expect(concurrentResponses.map((response) => response.status)).toEqual(
    Array.from({ length: 8 }, () => 200),
  );

  const concurrentBodies = await Promise.all(
    concurrentResponses.map((response) => response.json()),
  );
  expect(concurrentBodies).toEqual(
    concurrentIds.map((requestId) => ({ ok: true, requestId })),
  );

  const sequentialBodies = [];
  for (const id of Array.from({ length: 8 }, (_, index) =>
    `sequential-${index}`,
  )) {
    const response = await worker.fetch(queryUrl(id));
    expect(response.status).toBe(200);
    sequentialBodies.push(await response.json());
  }

  expect(sequentialBodies).toEqual(
    Array.from({ length: 8 }, (_, index) => ({
      ok: true,
      requestId: `sequential-${index}`,
    })),
  );
});

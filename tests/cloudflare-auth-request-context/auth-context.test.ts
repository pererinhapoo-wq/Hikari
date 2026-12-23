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

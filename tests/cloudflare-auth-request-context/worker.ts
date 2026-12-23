import { env } from "cloudflare:workers";
import { createAuthEndpoint } from "better-auth/api";
import { getMigrations } from "better-auth/db/migration";
import type { BetterAuthPlugin } from "better-auth";
import { Client, Pool } from "pg";
import { createAuth } from "../../src/lib/auth/server";
import { handleAuthGetRequest } from "../../src/routes/api/auth/$";

const testBindings = env as unknown as {
  HIKARI_AUTH_TEST_DB: {
    connectionString: string;
  };
};

// Deliberately module-scoped: this reproduces the pool lifetime used by the
// current production auth module, while pointing only at the temporary test DB.
const testPool = new Pool({
  connectionString: testBindings.HIKARI_AUTH_TEST_DB.connectionString,
  max: 2,
  connectionTimeoutMillis: 5000,
  idleTimeoutMillis: 30000,
});

const validSessionProbePlugin = {
  id: "cloudflare-auth-valid-session-probe",
  endpoints: {
    createValidSession: createAuthEndpoint(
      "/__test/create-valid-session",
      { method: "GET" },
      async (ctx) => {
        const user = await ctx.context.internalAdapter.createUser({
          name: "Cloudflare Auth Context Test",
          email: `auth-context-${crypto.randomUUID()}@example.test`,
          emailVerified: true,
        });
        const session = await ctx.context.internalAdapter.createSession(user.id);
        const cookie = ctx.context.createAuthCookie("session_token");

        await ctx.setSignedCookie(
          cookie.name,
          session.token,
          ctx.context.secret,
          {
            ...cookie.attributes,
            maxAge: ctx.context.sessionConfig.expiresIn,
          },
        );

        return ctx.json({ ok: true, userId: user.id });
      },
    ),
  },
} satisfies BetterAuthPlugin;

const testAuth = createAuth(testPool, [validSessionProbePlugin]);

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/__test/route-get-session") {
      const headers = new Headers();
      const cookie = request.headers.get("cookie");
      if (cookie) headers.set("cookie", cookie);

      return handleAuthGetRequest(
        new Request("https://hikari.test/api/auth/get-session", { headers }),
      );
    }

    if (url.pathname === "/__test/oauth-callback") {
      const requestPool = new Pool({
        connectionString: testBindings.HIKARI_AUTH_TEST_DB.connectionString,
        max: 1,
        connectionTimeoutMillis: 5000,
        idleTimeoutMillis: 30000,
      });
      requestPool.on("error", (error) => {
        console.warn("[test OAuth callback pool] idle client error:", error.message);
      });

      try {
        await requestPool.query("SELECT 1");
        const callbackRequest = new Request(
          "https://hikari.test/api/auth/oauth2/callback/grok-google",
          { headers: request.headers },
        );
        return await handleAuthGetRequest(callbackRequest, {
          handler: async () => new Response(null, {
            status: 302,
            headers: [
              ["Location", "https://hikari.test/"],
              ["Set-Cookie", "__Host-grok-auth.session_token=simulated-oauth-session; Path=/; Secure; HttpOnly; SameSite=Lax"],
            ],
          }),
        });
      } finally {
        await requestPool.end();
      }
    }

    if (url.pathname === "/__test/migrate") {
      try {
        const { toBeCreated, toBeAdded, runMigrations } = await getMigrations(
          testAuth.options,
        );
        await runMigrations();

        return Response.json({
          ok: true,
          tablesCreated: toBeCreated.length,
          columnsAdded: toBeAdded.length,
        });
      } catch (error) {
        return Response.json(
          {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          },
          { status: 500 },
        );
      }
    }

    if (url.pathname === "/__test/request-pool-query") {
      const requestId = url.searchParams.get("request") ?? "missing";
      const requestPool = new Pool({
        connectionString: testBindings.HIKARI_AUTH_TEST_DB.connectionString,
        max: 1,
        connectionTimeoutMillis: 5000,
        idleTimeoutMillis: 30000,
      });
      requestPool.on("error", (error) => {
        console.warn("[test request pool] idle client error:", error.message);
      });

      try {
        const result = await requestPool.query(
          "SELECT $1::text AS request_id",
          [requestId],
        );
        return Response.json({
          ok: true,
          requestId: result.rows[0]?.request_id ?? null,
        });
      } catch (error) {
        return Response.json(
          {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          },
          { status: 500 },
        );
      } finally {
        await requestPool.end();
      }
    }

    if (url.pathname === "/__test/db-query") {
      try {
        const requestId = url.searchParams.get("request") ?? "missing";
        const client = new Client({
          connectionString: testBindings.HIKARI_AUTH_TEST_DB.connectionString,
        });
        let closeError: string | null = null;
        const closeErrorObserved = new Promise<void>((resolve) => {
          client.once("error", (error: Error) => {
            closeError = error.message;
            resolve();
          });
        });

        try {
          await client.connect();
          const result = await client.query(
            "SELECT pg_sleep(0.1), $1::text AS request_id",
            [requestId],
          );
          await client.end();
          await Promise.race([
            closeErrorObserved,
            new Promise<void>((resolve) => setTimeout(resolve, 50)),
          ]);

          return Response.json({
            ok: true,
            requestId: result.rows[0]?.request_id ?? null,
            closeError,
          });
        } catch (error) {
          await client.end().catch(() => undefined);
          throw error;
        }
      } catch (error) {
        return Response.json(
          {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          },
          { status: 500 },
        );
      }
    }

    // A/B control: Better Auth with a PostgreSQL pool whose lifetime is
    // limited to this request. Production currently uses the module-scoped
    // pool above; this path checks whether Better Auth itself works when the
    // pool does not outlive the request context.
    const requestPool = new Pool({
      connectionString: testBindings.HIKARI_AUTH_TEST_DB.connectionString,
      max: 1,
      connectionTimeoutMillis: 5000,
      idleTimeoutMillis: 30000,
    });
    requestPool.on("error", (error) => {
      console.warn("[test Better Auth request pool] idle client error:", error.message);
    });

    try {
      const requestAuth = createAuth(requestPool, [validSessionProbePlugin]);
      return await requestAuth.handler(request);
    } finally {
      await requestPool.end();
    }
  },
};

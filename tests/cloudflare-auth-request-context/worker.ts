import { env } from "cloudflare:workers";
import { getMigrations } from "better-auth/db/migration";
import { Client, Pool } from "pg";
import { createAuth } from "../../src/lib/auth/server";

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

const testAuth = createAuth(testPool);

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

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

    if (url.pathname === "/__test/pool-query") {
      try {
        const requestId = url.searchParams.get("request") ?? "missing";
        const result = await testPool.query(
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

    return testAuth.handler(request);
  },
};

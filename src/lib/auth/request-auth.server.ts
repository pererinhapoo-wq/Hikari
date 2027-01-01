import { auth, createAuth } from "./server";
import { createRequestAuthDatabase } from "./database.server";
import { withRequestAuthScope } from "./request-auth-scope.server";

/**
 * Runs a Better Auth operation with a database pool owned by this operation's
 * request lifetime. The deployed PostgreSQL pool is always closed after the
 * awaited operation; Preview keeps its existing PGLite auth instance.
 */
export function withRequestAuth<TResult>(
  run: (requestAuth: typeof auth) => Promise<TResult>,
): Promise<TResult> {
  return withRequestAuthScope({
    createDatabase: createRequestAuthDatabase,
    createAuth: (database) => createAuth(database),
    fallbackAuth: auth,
    operation: "better-auth-session",
    run,
  });
}

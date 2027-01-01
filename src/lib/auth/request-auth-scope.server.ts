export interface RequestAuthDatabase<TDatabase> {
  database: TDatabase;
  close: () => Promise<void>;
}

export interface RequestAuthScopeOptions<TDatabase, TAuth, TResult> {
  createDatabase: () => RequestAuthDatabase<TDatabase> | null;
  createAuth: (database: TDatabase) => TAuth;
  fallbackAuth: TAuth;
  run: (auth: TAuth) => Promise<TResult>;
  /** Optional safe label for tracing a request-scoped auth operation. */
  operation?: string;
}

/**
 * Runs one auth operation inside the lifetime of its request-scoped database.
 * The callback is fully awaited before the database is closed. A null database
 * keeps the existing shared Preview/PGLite auth instance unchanged.
 */
export async function withRequestAuthScope<TDatabase, TAuth, TResult>(
  options: RequestAuthScopeOptions<TDatabase, TAuth, TResult>,
): Promise<TResult> {
  const operation = options.operation ?? "unlabeled";
  const logStage = (
    stage: string,
    status: "start" | "success" | "failure",
    startedAt?: number,
    error?: unknown,
  ) => {
    console.info("[request-auth-scope]", {
      operation,
      stage,
      status,
      elapsedMs: startedAt === undefined ? undefined : Date.now() - startedAt,
      errorName:
        error instanceof Error ? error.name : error === undefined ? undefined : "UnknownError",
    });
  };

  const createDatabaseStartedAt = Date.now();
  logStage("create_database", "start");
  const scoped = options.createDatabase();
  logStage("create_database", "success", createDatabaseStartedAt);

  if (!scoped) {
    const runStartedAt = Date.now();
    logStage("run_fallback_auth", "start");
    try {
      const result = await options.run(options.fallbackAuth);
      logStage("run_fallback_auth", "success", runStartedAt);
      return result;
    } catch (error) {
      logStage("run_fallback_auth", "failure", runStartedAt, error);
      throw error;
    }
  }

  try {
    const createAuthStartedAt = Date.now();
    logStage("create_auth", "start");
    const requestAuth = options.createAuth(scoped.database);
    logStage("create_auth", "success", createAuthStartedAt);

    const runStartedAt = Date.now();
    logStage("run_auth", "start");
    try {
      const result = await options.run(requestAuth);
      logStage("run_auth", "success", runStartedAt);
      return result;
    } catch (error) {
      logStage("run_auth", "failure", runStartedAt, error);
      throw error;
    }
  } finally {
    const closeStartedAt = Date.now();
    logStage("close_database", "start");
    try {
      await scoped.close();
      logStage("close_database", "success", closeStartedAt);
    } catch (error) {
      logStage("close_database", "failure", closeStartedAt, error);
      throw error;
    }
  }
}

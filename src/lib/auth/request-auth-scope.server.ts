export interface RequestAuthDatabase<TDatabase> {
  database: TDatabase;
  close: () => Promise<void>;
}

export interface RequestAuthScopeOptions<TDatabase, TAuth, TResult> {
  createDatabase: () => RequestAuthDatabase<TDatabase> | null;
  createAuth: (database: TDatabase) => TAuth;
  fallbackAuth: TAuth;
  run: (auth: TAuth) => Promise<TResult>;
}

/**
 * Runs one auth operation inside the lifetime of its request-scoped database.
 * The callback is fully awaited before the database is closed. A null database
 * keeps the existing shared Preview/PGLite auth instance unchanged.
 */
export async function withRequestAuthScope<TDatabase, TAuth, TResult>(
  options: RequestAuthScopeOptions<TDatabase, TAuth, TResult>,
): Promise<TResult> {
  const scoped = options.createDatabase();

  if (!scoped) {
    return options.run(options.fallbackAuth);
  }

  try {
    const requestAuth = options.createAuth(scoped.database);
    return await options.run(requestAuth);
  } finally {
    await scoped.close();
  }
}

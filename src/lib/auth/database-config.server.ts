export type AuthDatabaseBackend =
  | { source: "postgres"; connectionString: string }
  | { source: "pglite" };

type AuthDatabaseEnv = Record<string, string | undefined>;

export class AuthDatabaseConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthDatabaseConfigurationError";
  }
}

export function resolveAuthDatabaseBackend(
  envObj?: AuthDatabaseEnv,
): AuthDatabaseBackend {
  const runtime = globalThis as typeof globalThis & {
    __hikariAuthDatabaseUrl?: string;
  };
  const runtimeEnv =
    envObj ??
    (typeof process !== "undefined" ? process.env : {});
  // Explicit arguments remain authoritative for tests and callers. In Workers,
  // read the request's binding injected by the TanStack Start server entry.
  const connectionString = (
    envObj
      ? runtimeEnv.DATABASE_URL_CORE_2
      : runtime.__hikariAuthDatabaseUrl ?? runtimeEnv.DATABASE_URL_CORE_2
  )?.trim();
  if (connectionString) {
    return { source: "postgres", connectionString };
  }

  const isProduction =
    runtimeEnv.NODE_ENV?.trim().toLowerCase() === "production" ||
    runtimeEnv.VERCEL_ENV?.trim().toLowerCase() === "production";
  if (isProduction) {
    throw new AuthDatabaseConfigurationError(
      "DATABASE_URL_CORE_2 não está configurada em ambiente de produção. Better Auth opera exclusivamente com HIKARI CORE 2.",
    );
  }

  return { source: "pglite" };
}

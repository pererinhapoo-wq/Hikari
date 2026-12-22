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
  envObj: AuthDatabaseEnv = process.env,
): AuthDatabaseBackend {
  const connectionString = envObj.DATABASE_URL_CORE_2?.trim();
  if (connectionString) {
    return { source: "postgres", connectionString };
  }

  const isProduction =
    envObj.NODE_ENV?.trim().toLowerCase() === "production" ||
    envObj.VERCEL_ENV?.trim().toLowerCase() === "production";
  if (isProduction) {
    throw new AuthDatabaseConfigurationError(
      "DATABASE_URL_CORE_2 não está configurada em ambiente de produção. Better Auth não pode usar DATABASE_URL como fallback.",
    );
  }

  if (envObj.DATABASE_URL?.trim()) {
    throw new AuthDatabaseConfigurationError(
      "DATABASE_URL_CORE_2 não está configurada. Better Auth não pode usar DATABASE_URL; o PGLite compartilhado também não está disponível.",
    );
  }

  return { source: "pglite" };
}

export interface OptionalAuthDeps {
  assertSameSiteRequest: () => void;
  currentRequestHasPotentialCredentials: () => boolean;
  markCurrentSsrResponsePrivate: () => void;
  getSessionUser: (
    bearerToken?: string,
  ) => Promise<{ id: string; email: string | null } | null>;
  isAuthConfigured: () => boolean;
  isViteAuthDisabled: () => boolean;
  hasDatabaseUrl: () => boolean;
  devUserId: string;
}

/**
 * Resolução real do `userId` opcional para `optionalAuthMiddleware`.
 * Garante isolamento same-site, marca SSR como privado diante de qualquer
 * credencial/usuário/falha e preserva fallback `dev-user` apenas quando
 * auth está desativado e não há DATABASE_URL configurado.
 */
export async function resolveOptionalAuthUserIdWithDeps(
  params: { bearerToken?: string },
  deps: OptionalAuthDeps,
): Promise<{ userId: string | null }> {
  deps.assertSameSiteRequest();

  const hasCredentials =
    Boolean(params.bearerToken) || deps.currentRequestHasPotentialCredentials();
  if (hasCredentials) {
    deps.markCurrentSsrResponsePrivate();
  }

  let userId: string | null = null;
  try {
    const user = await deps.getSessionUser(params.bearerToken);
    if (user) {
      userId = user.id;
      deps.markCurrentSsrResponsePrivate();
    } else if (
      !deps.isAuthConfigured() &&
      deps.isViteAuthDisabled() &&
      !deps.hasDatabaseUrl()
    ) {
      userId = deps.devUserId;
      deps.markCurrentSsrResponsePrivate();
    }
  } catch {
    deps.markCurrentSsrResponsePrivate();
    userId = null;
  }

  return { userId };
}

export async function resolveOptionalAuthFromRequest(
  bearerToken?: string,
): Promise<{ userId: string | null }> {
  const [{ assertSameSiteRequest }, cacheHeaders, verify] = await Promise.all([
    import("./isolation.server"),
    import("../ssr-cache-headers.server"),
    import("./verify.server"),
  ]);

  return resolveOptionalAuthUserIdWithDeps(
    { bearerToken },
    {
      assertSameSiteRequest,
      currentRequestHasPotentialCredentials:
        cacheHeaders.currentRequestHasPotentialCredentials,
      markCurrentSsrResponsePrivate: cacheHeaders.markCurrentSsrResponsePrivate,
      getSessionUser: verify.getSessionUser,
      isAuthConfigured: () => verify.authConfigured,
      isViteAuthDisabled: () => process.env.VITE_AUTH_ENABLED === "false",
      hasDatabaseUrl: () => Boolean(process.env.DATABASE_URL_CORE_2?.trim()),
      devUserId: verify.DEV_USER_ID,
    },
  );
}

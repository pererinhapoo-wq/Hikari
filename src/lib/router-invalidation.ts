export interface MinimalRouterMatch {
  id: string;
  routeId: string;
}

export interface ClientInvalidatableRouter {
  state?: {
    matches?: readonly MinimalRouterMatch[];
  };
  stores?: {
    matches?: {
      get: () => readonly MinimalRouterMatch[];
    };
  };
  _committed?: readonly MinimalRouterMatch[];
  invalidate: (opts?: {
    filter?: (match: MinimalRouterMatch) => boolean;
    sync?: boolean;
  }) => Promise<void>;
  clearCache?: (opts?: {
    filter?: (match: MinimalRouterMatch) => boolean;
  }) => void;
}

export const AUTH_SENSITIVE_ROUTE_IDS = new Set<string>([
  "__root__",
  "/account",
  "/profile/$nick",
  "/settings-account",
  "/settings-privacy",
  "/settings-profile",
  "/anime/$id",
  "/watch_/$id/$ep",
  "/notifications",
  "/my-list",
  "/admin",
  "/admin/",
  "/admin/$id",
  "/admin/users",
  "/admin/calendar",
]);

let registeredClientRouter: ClientInvalidatableRouter | null = null;

function isBrowser(): boolean {
  return typeof window !== "undefined";
}

export function registerClientRouter(
  router: ClientInvalidatableRouter | null,
): void {
  if (!isBrowser()) return;
  registeredClientRouter = router;
}

export function getRegisteredClientRouter(): ClientInvalidatableRouter | null {
  if (!isBrowser()) return null;
  if (registeredClientRouter) return registeredClientRouter;
  const globalRouter = (
    globalThis as { __TSR_ROUTER__?: ClientInvalidatableRouter }
  ).__TSR_ROUTER__;
  return globalRouter ?? null;
}

function getCommittedMatches(
  router: ClientInvalidatableRouter,
): readonly MinimalRouterMatch[] {
  if (Array.isArray(router.state?.matches)) {
    return router.state.matches;
  }
  const storeMatches = router.stores?.matches?.get?.();
  if (Array.isArray(storeMatches)) {
    return storeMatches;
  }
  if (Array.isArray(router._committed)) {
    return router._committed;
  }
  return [];
}

/**
 * Invalida rotas específicas no cache do TanStack Router sem disparar recarregamento global.
 *
 * - Para rotas inativas em `_cache` / `_preloads`: remove apenas as entradas correspondentes via `clearCache`
 *   (zero requisições imediatas em segundo plano e zero flash de dado antigo na reentrada).
 * - Para rotas atualmente montadas (`_committed`): chama `invalidate` filtrado somente quando
 *   `includeCommitted !== false`.
 */
export async function invalidateRouterRoutes(
  routeIds: readonly string[],
  options: {
    includeCommitted?: boolean;
    router?: ClientInvalidatableRouter | null;
  } = {},
): Promise<void> {
  const router = options.router ?? getRegisteredClientRouter();
  if (!router || routeIds.length === 0) return;

  const targetSet = new Set(routeIds);
  const committedMatches = getCommittedMatches(router);
  const committedTargetIds = new Set(
    committedMatches
      .filter((match) => targetSet.has(match.routeId))
      .map((match) => match.id),
  );

  if (typeof router.clearCache === "function") {
    router.clearCache({
      filter: (match) =>
        targetSet.has(match.routeId) && !committedTargetIds.has(match.id),
    });

    if (options.includeCommitted !== false && committedTargetIds.size > 0) {
      await router
        .invalidate({
          filter: (match) => committedTargetIds.has(match.id),
        })
        .catch(() => {});
    }
    return;
  }

  await router
    .invalidate({
      filter: (match) =>
        targetSet.has(match.routeId) &&
        (options.includeCommitted !== false || !committedTargetIds.has(match.id)),
    })
    .catch(() => {});
}

export function clearAllRouterCache(
  routerOverride?: ClientInvalidatableRouter | null,
): void {
  const router = routerOverride ?? getRegisteredClientRouter();
  if (!router) return;
  router.clearCache?.();
}

/**
 * Limpa todo o cache de rotas inativas/preloads e revalida apenas `__root__` e rotas
 * sensíveis à identidade autenticada que estejam atualmente montadas.
 */
export async function invalidateAllPrivateAndAuthRouterState(
  routerOverride?: ClientInvalidatableRouter | null,
): Promise<void> {
  const router = routerOverride ?? getRegisteredClientRouter();
  if (!router) return;

  router.clearCache?.();
  await router
    .invalidate({
      filter: (match) => AUTH_SENSITIVE_ROUTE_IDS.has(match.routeId),
    })
    .catch(() => {});
}

import type { AppUser } from "@/lib/auth/use-current-user";
import { hasSignedOutCookieInHeader } from "@/lib/auth/auth-markers";
import {
  hasPlausibleHikariAuthCredential,
  hasPotentialAuthCredentials,
} from "./ssr-cache-policy";

export interface RootSessionProfileRow {
  displayName: string | null;
  nick: string | null;
  avatarUrl: string | null;
  role: string | null;
}

export interface RootSessionDeps {
  getRequest: () => Request | null | undefined;
  isRealAuthActive: () => boolean;
  getSession: (
    headers: Headers,
  ) => Promise<{
    user?: {
      id: string;
      name?: string | null;
      email?: string | null;
      image?: string | null;
    } | null;
  } | null>;
  loadProfile: (userId: string) => Promise<RootSessionProfileRow | null>;
  isAuthorizedAdminAccount: (params: {
    userId: string | null | undefined;
    email?: string | null;
    profileRole?: string | null;
  }) => Promise<boolean>;
  markPrivate: () => void;
  markAnonymousRoot: () => void;
  hasPlausibleCredentials?: (headers: Headers) => boolean;
  onImplausibleCredentials?: (request: Request) => void;
}

/**
 * Resolve a sessão do usuário para o SSR da rota raiz (`__root.tsx`) com
 * separação explícita entre:
 * - Ausência de credenciais (anônimo puro, marca `x-hikari-ssr-anon-root`),
 * - Credenciais presentes porém inválidas/expiradas (fail-closed -> `null` + `private, no-store`),
 * - Sessão autenticada ou admin válida (preserva `sessionUser`/`isAdmin` + `private, no-store`),
 * - Qualquer falha em sessão, Neon ou autorização (fail-closed -> `null`/`isAdmin:false` + `private, no-store`).
 */
export async function resolveRootSessionUserWithDeps(
  deps: RootSessionDeps,
): Promise<AppUser | null> {
  try {
    const request = deps.getRequest();
    if (!request) {
      deps.markPrivate();
      return null;
    }

    if (hasSignedOutCookieInHeader(request.headers.get("cookie"))) {
      deps.markPrivate();
      return null;
    }

    const hasCredentials = hasPotentialAuthCredentials(request.headers);
    if (hasCredentials) {
      deps.markPrivate();
    }

    if (!deps.isRealAuthActive()) {
      if (!hasCredentials) {
        deps.markAnonymousRoot();
      }
      return null;
    }

    if (
      hasCredentials &&
      deps.hasPlausibleCredentials &&
      !deps.hasPlausibleCredentials(request.headers)
    ) {
      deps.onImplausibleCredentials?.(request);
      return null;
    }

    if (!hasCredentials && deps.hasPlausibleCredentials) {
      deps.markAnonymousRoot();
      return null;
    }

    const session = await deps.getSession(request.headers);
    if (!session?.user) {
      if (!hasCredentials) {
        deps.markAnonymousRoot();
      }
      return null;
    }

    deps.markPrivate();
    const resolvedUser: AppUser = {
      id: session.user.id,
      displayName: session.user.name ?? null,
      primaryEmail: session.user.email ?? null,
      profileImageUrl: session.user.image ?? null,
      profileNick: null,
      isDevFallback: false,
    };

    let resolvedProfileRole: string | null | undefined = undefined;

    try {
      const prof = await deps.loadProfile(resolvedUser.id);
      resolvedProfileRole = prof?.role ?? null;

      if (prof?.displayName) {
        resolvedUser.displayName = prof.displayName;
      }
      if (prof?.avatarUrl) {
        resolvedUser.profileImageUrl = prof.avatarUrl;
      }
      if (prof?.nick) {
        resolvedUser.profileNick = prof.nick;
      }
    } catch {
      // Fallback seguro: mantém os metadados básicos da sessão caso o perfil falhe
    }

    try {
      resolvedUser.isAdmin = await deps.isAuthorizedAdminAccount({
        userId: resolvedUser.id,
        email: resolvedUser.primaryEmail,
        profileRole: resolvedProfileRole,
      });
    } catch {
      resolvedUser.isAdmin = false;
    }

    return resolvedUser;
  } catch {
    deps.markPrivate();
    return null;
  }
}

const rootSessionRequestCache = new WeakMap<Request, Promise<AppUser | null>>();

export async function resolveCurrentRootSessionUser(): Promise<AppUser | null> {
  const {
    getCurrentRequestSafe,
    markCurrentSsrResponsePrivate,
    markCurrentSsrRootAnonymous,
  } = await import("./ssr-cache-headers.server");

  const req = getCurrentRequestSafe();
  if (req) {
    const cached = rootSessionRequestCache.get(req);
    if (cached) {
      return cached;
    }
  }

  const promise = (async (): Promise<AppUser | null> => {
    try {
      const { authConfigured } = await import("@/lib/auth/server");
      const { withRequestAuth } = await import("@/lib/auth/request-auth.server");
      const { gateIdentityEnabled } = await import(
        "@/lib/auth/gate-identity.server"
      );
      const { getSql, isLegacyCoreDisabled } = await import("@/lib/db");
      const { fetchProfileIdentityByUserId } = await import("@/lib/profile-db");
      const { isAuthorizedAdminAccount } = await import("@/lib/auth/admin-guard");
      const { scheduleRedisBackgroundWrite } = await import("@/lib/redis");
      const { evaluateAdaptiveGate } = await import(
        "@/lib/security/adaptive-gate.server"
      );

      return await resolveRootSessionUserWithDeps({
        getRequest: () => req,
        isRealAuthActive: () => authConfigured || gateIdentityEnabled(),
        hasPlausibleCredentials: hasPlausibleHikariAuthCredential,
        onImplausibleCredentials: (r) => {
          scheduleRedisBackgroundWrite(
            evaluateAdaptiveGate({
              request: r,
              scope: "fake_credentials",
            }),
            "trackImplausibleSsrCredentials",
          );
        },
        getSession: (headers) =>
          withRequestAuth((requestAuth) =>
            requestAuth.api.getSession({ headers }),
          ),
        loadProfile: async (userId) => {
          const [coreRoleResult, profileIdentityResult] = await Promise.allSettled([
            (async () => {
              if (isLegacyCoreDisabled()) {
                return null;
              }
              const sql = await getSql();
              const roleRows = await sql<{ role: string | null }>`
                select "role"
                from "profile"
                where "userId" = ${userId}
                limit 1
              `;
              return roleRows[0]?.role ?? null;
            })(),
            fetchProfileIdentityByUserId(userId),
          ]);

          const role =
            coreRoleResult.status === "fulfilled" ? coreRoleResult.value : null;
          const identity =
            profileIdentityResult.status === "fulfilled"
              ? profileIdentityResult.value
              : null;

          if (!identity && role === null) {
            return null;
          }

          return {
            displayName: identity?.displayName ?? null,
            nick: identity?.nick ?? null,
            avatarUrl: identity?.avatarUrl ?? null,
            role,
          };
        },
        isAuthorizedAdminAccount,
        markPrivate: markCurrentSsrResponsePrivate,
        markAnonymousRoot: markCurrentSsrRootAnonymous,
      });
    } catch {
      markCurrentSsrResponsePrivate();
      return null;
    }
  })();

  if (req) {
    rootSessionRequestCache.set(req, promise);
  }

  return promise;
}

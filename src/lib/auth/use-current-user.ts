import { createContext, useContext, useSyncExternalStore } from "react";
import {
  PREVIEW_ADMIN_EMAIL_STORAGE_KEY,
  hasSignedOutClientMarker,
  subscribeAuthMarkerChange,
} from "./auth-markers";
import { authClient, authEnabled } from "./client";
import { getCachedProfileMeta } from "@/lib/profile-client-cache";

/** Normalized user shape used across the app, auth on or off. */
export type AppUser = {
  id: string;
  displayName: string | null;
  primaryEmail: string | null;
  profileImageUrl: string | null;
  profileNick?: string | null;
  /** Verificado no servidor (ADMIN_USER_IDS, HIKARI_ADMIN_EMAILS ou profile.role === 'admin'). */
  isAdmin?: boolean;
  /** True when this is the sandbox/dev fallback (auth not configured). */
  isDevFallback: boolean;
};

/**
 * Context populated by the root route SSR loader so authenticated cookie
 * sessions render immediately on SSR and first client paint without flashing
 * signed-out UI.
 */
export const InitialSessionUserContext = createContext<AppUser | null>(null);

/**
 * SSR-synced signed-out marker context so SSR and client hydration agree when
 * the user recently signed out and reloaded the page.
 */
export const InitialSignedOutContext = createContext<boolean>(false);

const getSignedOutSnapshot = (): boolean => hasSignedOutClientMarker();
const getAdminEmailSnapshot = (): string | null => {
  try {
    return window.sessionStorage.getItem(PREVIEW_ADMIN_EMAIL_STORAGE_KEY);
  } catch {
    return null;
  }
};
const getAdminEmailServerSnapshot = (): string | null => null;

/**
 * Stable fallback user, used ONLY when auth is disabled
 * (`VITE_AUTH_ENABLED=false`, the shipped default). With auth on, the sandbox
 * live preview does real sign-in via the baked preview client. Its id is
 * `"dev-user"` — the SAME id `verify.server.ts` returns server-side — so per-user
 * rows written in that mode belong to one consistent owner.
 */
export const DEV_USER: AppUser = {
  id: "dev-user",
  displayName: "Dev User",
  primaryEmail: "dev@example.com",
  profileImageUrl: null,
  profileNick: null,
  isDevFallback: true,
};

/** `useCurrentUserState()` result: the user plus the session-loading flag. */
export type CurrentUserState = {
  /** The user — `null` BOTH while the session loads and when signed out. */
  user: AppUser | null;
  /** True while the session is still resolving — don't treat `user: null` as signed out yet. */
  isPending: boolean;
};

export function useCurrentUserState(): CurrentUserState {
  const initialSessionUser = useContext(InitialSessionUserContext);
  const initialSignedOut = useContext(InitialSignedOutContext);

  const isSignedOut = useSyncExternalStore(
    subscribeAuthMarkerChange,
    getSignedOutSnapshot,
    () => initialSignedOut,
  );

  if (!authEnabled) {
    // eslint-disable-next-line react-hooks/rules-of-hooks -- authEnabled is constant for the app's lifetime
    const adminEmailOverride = useSyncExternalStore(
      subscribeAuthMarkerChange,
      getAdminEmailSnapshot,
      getAdminEmailServerSnapshot,
    );

    if (isSignedOut) {
      return {
        user: null,
        isPending: false,
      };
    }

    if (adminEmailOverride) {
      return {
        user: {
          ...DEV_USER,
          primaryEmail: adminEmailOverride,
          displayName: "Admin Hikari",
          isDevFallback: false,
        },
        isPending: false,
      };
    }
    return {
      user: initialSessionUser ?? null,
      isPending: false,
    };
  }

  const { data, isPending } = authClient.useSession();

  if (isSignedOut) {
    return {
      user: null,
      isPending: false,
    };
  }
  const user = data?.user;
  if (user) {
    const matchesInitial = initialSessionUser?.id === user.id;
    const cachedMeta = getCachedProfileMeta(user.id);
    return {
      user: {
        id: user.id,
        displayName: user.name ?? (matchesInitial ? initialSessionUser.displayName : null) ?? cachedMeta?.nick ?? null,
        primaryEmail: user.email ?? null,
        profileImageUrl:
          (matchesInitial && initialSessionUser.profileImageUrl) ||
          cachedMeta?.image ||
          user.image ||
          null,
        profileNick: matchesInitial ? (initialSessionUser.profileNick ?? null) : (cachedMeta?.nick ?? null),
        isAdmin: matchesInitial ? initialSessionUser.isAdmin : undefined,
        isDevFallback: false,
      },
      isPending: false,
    };
  }

  // Enquanto o useSession() ainda está validando no cliente (isPending ou data ainda não carregou),
  // preserva o usuário já verificado via cookie no SSR para evitar flash de "Entrar" ou sumir o avatar.
  if (initialSessionUser && (isPending || data === undefined || data === null)) {
    return {
      user: initialSessionUser,
      isPending: false,
    };
  }

  return {
    user: null,
    isPending,
  };
}

/**
 * Convenience view of `useCurrentUserState().user` for display (e.g.
 * `user?.displayName ?? "Guest"`). NOTE: `null` means *loading OR signed out* —
 * for redirects/guards use `useCurrentUserState()` and check `isPending`.
 */
export function useCurrentUser(): AppUser | null {
  return useCurrentUserState().user;
}

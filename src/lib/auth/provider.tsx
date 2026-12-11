import { type ReactNode, lazy, Suspense, useEffect, useState } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { invalidateAllProfileCaches } from "@/lib/profile-client-cache";
import { clearAllRouterCache } from "@/lib/router-invalidation";
import { useHikariStore } from "@/lib/store";
import {
  hasSignedOutClientMarker,
  notifyAuthMarkerChange,
} from "./auth-markers";
import {
  authClient,
  authEnabled,
  clearClientSessionAtom,
} from "./client";
import {
  type AppUser,
  InitialSessionUserContext,
  InitialSignedOutContext,
} from "./use-current-user";

const LazyToaster = lazy(() => import("@/components/lazy-toaster"));

function makeQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { staleTime: 60_000, refetchOnWindowFocus: false, retry: 1 },
    },
  });
}

export function AuthProvider({
  children,
  initialSessionUser = null,
  initialSignedOut = false,
}: {
  children: ReactNode;
  initialSessionUser?: AppUser | null;
  initialSignedOut?: boolean;
}) {
  const [client] = useState(makeQueryClient);
  const [toasterReady, setToasterReady] = useState(false);

  useEffect(() => {
    setToasterReady(true);

    if (hasSignedOutClientMarker()) {
      clearClientSessionAtom();
    }

    const handlePageShow = (event: PageTransitionEvent) => {
      if (hasSignedOutClientMarker()) {
        clearClientSessionAtom();
        invalidateAllProfileCaches();
        clearAllRouterCache();
        try {
          useHikariStore.getState().setCurrentUserId(null);
        } catch {
          // ignore
        }
        notifyAuthMarkerChange();
        return;
      }

      if (event.persisted && authEnabled) {
        void authClient.getSession().catch(() => {});
      }
    };

    window.addEventListener("pageshow", handlePageShow);
    return () => {
      window.removeEventListener("pageshow", handlePageShow);
    };
  }, []);

  return (
    <InitialSignedOutContext.Provider value={initialSignedOut}>
      <InitialSessionUserContext.Provider value={initialSessionUser}>
        <QueryClientProvider client={client}>
          {children}
          {toasterReady && (
            <Suspense fallback={null}>
              <LazyToaster
                theme="dark"
                position="bottom-center"
                toastOptions={{
                  className: "font-sans",
                  style: {
                    background: "var(--color-elevated)",
                    color: "var(--color-fg)",
                    border: "1px solid var(--color-border)",
                  },
                }}
              />
            </Suspense>
          )}
        </QueryClientProvider>
      </InitialSessionUserContext.Provider>
    </InitialSignedOutContext.Provider>
  );
}

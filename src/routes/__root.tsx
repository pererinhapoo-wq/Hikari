import { lazy, Suspense, useEffect, useState } from "react";
import {
  createRootRoute,
  HeadContent,
  Scripts,
  ScrollRestoration,
} from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";

import { AuthProvider } from "@/lib/auth/provider";
import type { AppUser } from "@/lib/auth/use-current-user";
import { getPublicSettings } from "@/lib/settings/settings.functions";
import { buildUnavailablePublicSettings } from "@/lib/settings/settings-types";
import { PublicSettingsProvider } from "@/lib/settings/use-public-settings";

import { PreviewHostBridge } from "@/components/preview-host-bridge";

import { Shell } from "@/components/shell";

import {
  markSsrPrivateOnServer,
  markSsrRootAnonymousOnServer,
} from "@/lib/ssr-cache-bridge";
import {
  ensureVisitorTrustVerified,
  recheckVisitorTrustIfExpired,
} from "@/lib/security/adaptive-challenge-client";

import appCss from "../styles.css?url";

const fetchRootSessionState = createServerFn({ method: "GET" }).handler(
  async (): Promise<{ sessionUser: AppUser | null; isSignedOut: boolean }> => {
    const [{ resolveCurrentRootSessionUser }, { getRequestHeaders }, { hasSignedOutCookieInHeader }] =
      await Promise.all([
        import("@/lib/ssr-root-session.server"),
        import("@tanstack/react-start/server"),
        import("@/lib/auth/auth-markers"),
      ]);
    const headers = getRequestHeaders();
    const isSignedOut = hasSignedOutCookieInHeader(headers.get("cookie"));
    const sessionUser = isSignedOut ? null : await resolveCurrentRootSessionUser();
    return { sessionUser, isSignedOut };
  },
);

const APP_NAME = "HIKARI";

const LazyAnalytics = lazy(() =>
  import("@vercel/analytics/react").then((m) => ({ default: m.Analytics })),
);

function DeferredAnalytics() {
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    setMounted(true);
  }, []);

  if (!mounted) return null;

  return (
    <Suspense fallback={null}>
      <LazyAnalytics />
    </Suspense>
  );
}

export const Route = createRootRoute({
  staleTime: Infinity,
  shouldReload: false,
  loader: async () => {
    let rootSessionFailed = false;
    let publicSettingsFailed = false;
    const [sessionStateResult, publicSettingsResult] = await Promise.all([
      fetchRootSessionState().catch(() => {
        rootSessionFailed = true;
        return { sessionUser: null, isSignedOut: false };
      }),
      getPublicSettings().catch(() => {
        publicSettingsFailed = true;
        return buildUnavailablePublicSettings();
      }),
    ]);

    // Fail closed if the server function unexpectedly returns no payload.
    // Keep the response private so an authenticated or degraded page is never shared-cacheable.
    const sessionState =
      sessionStateResult ?? { sessionUser: null, isSignedOut: false };
    if (!sessionStateResult) rootSessionFailed = true;

    const publicSettings = publicSettingsResult ?? buildUnavailablePublicSettings();
    if (!publicSettingsResult || publicSettings.maintenance?.unavailable) {
      publicSettingsFailed = true;
    }

    const { sessionUser, isSignedOut } = sessionState;
    if (typeof window === "undefined") {
      if (
        rootSessionFailed ||
        publicSettingsFailed ||
        sessionUser !== null ||
        isSignedOut
      ) {
        await markSsrPrivateOnServer();
      } else {
        await markSsrRootAnonymousOnServer();
      }
    }
    return {
      sessionUser,
      isSignedOut,
      publicSettings,
    };
  },
  head: ({ loaderData }) => ({
    meta: [
      { title: loaderData?.publicSettings?.site_name || APP_NAME },
      {
        name: "description",
        content:
          loaderData?.publicSettings?.site_description ||
          "Hikari 光 — catálogo e streaming de animes. Temporada, populares, trailers e Minha Lista.",
      },
      {
        name: "theme-color",
        content: "#08070d",
      },
    ],

    links: [
      {
        rel: "icon",
        type: "image/svg+xml",
        href: "/favicon.svg",
      },
      {
        rel: "manifest",
        href: "/__grok/manifest.webmanifest",
      },
      {
        rel: "apple-touch-icon",
        href: "/__grok/icon-180.png",
      },
      {
        rel: "preload",
        as: "font",
        type: "font/woff2",
        href: "/assets/fonts/manrope-latin.woff2",
        crossOrigin: "anonymous",
      },
    ],
  }),

  component: RootDocument,
});

function RootDocument() {
  const loaderData = Route.useLoaderData();

  useEffect(() => {
    void ensureVisitorTrustVerified();

    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        void recheckVisitorTrustIfExpired();
      }
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, []);

  return (
    <html
      lang="pt-BR"
      className="antialiased"
      style={{ backgroundColor: "#08070d", color: "#f4f4f1" }}
      suppressHydrationWarning
    >
      <head>
        <meta charSet="utf-8" />
        <meta
          name="viewport"
          content="width=device-width, initial-scale=1, interactive-widget=resizes-content"
        />
        <link rel="stylesheet" href={appCss} />
        <link
          rel="preload"
          as="image"
          type="image/webp"
          href="/assets/hikari-logo-final-transparent.webp"
          fetchPriority="high"
        />
        <link rel="preconnect" href="https://s4.anilist.co" />
        <link rel="dns-prefetch" href="https://s4.anilist.co" />
        <HeadContent />
        <script
          dangerouslySetInnerHTML={{
            __html: `
              (function () {
                function setThemeColorMeta(color) {
                  var meta = document.querySelector('meta[name="theme-color"]');
                  if (!meta) {
                    meta = document.createElement("meta");
                    meta.name = "theme-color";
                    document.head.appendChild(meta);
                  }
                  meta.content = color;
                }

                function applyTheme() {
                  try {
                    var match = document.cookie.match(/(?:^|;\\s*)hikari-theme=([^;]+)/);
                    var theme = match ? decodeURIComponent(match[1]) : null;
                    if (theme === "Claro") {
                      document.documentElement.setAttribute("data-theme", "light");
                      document.documentElement.style.backgroundColor = "#f7f7f5";
                      document.documentElement.style.color = "#171717";
                      document.documentElement.style.colorScheme = "light";
                      setThemeColorMeta("#f7f7f5");
                    } else {
                      document.documentElement.removeAttribute("data-theme");
                      document.documentElement.style.backgroundColor = "#08070d";
                      document.documentElement.style.color = "#f4f4f1";
                      document.documentElement.style.colorScheme = "dark";
                      setThemeColorMeta("#08070d");
                    }
                  } catch (e) {}
                }

                applyTheme();

                window.addEventListener(
                  "pageshow",
                  function () {
                    applyTheme();
                  }
                );
              })();
            `,
          }}
        />
      </head>

      <body style={{ backgroundColor: "inherit", color: "inherit" }}>
        <PreviewHostBridge />

        <AuthProvider
          initialSessionUser={loaderData?.sessionUser ?? null}
          initialSignedOut={loaderData?.isSignedOut ?? false}
        >
          <PublicSettingsProvider initialSettings={loaderData?.publicSettings ?? null}>
            <Shell />
          </PublicSettingsProvider>
        </AuthProvider>

        <ScrollRestoration />

        <Scripts />

        <DeferredAnalytics />
      </body>
    </html>
  );
}

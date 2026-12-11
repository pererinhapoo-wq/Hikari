import { describe, it } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToString } from "react-dom/server";
import { execFileSync } from "node:child_process";

import {
  hasSignedOutCookieInHeader,
  getSignedOutSetCookieHeader,
} from "./auth-markers";
import { resolveRootSessionUserWithDeps } from "../ssr-root-session.server";
import { handleAuthGetRequest, handleAuthPostRequest } from "../../routes/api/auth/$";
import {
  clearClientAdminAccessCache,
} from "./use-admin-access";
import {
  invalidateAllProfileCaches,
  setCachedProfileMeta,
  getCachedProfileMeta,
  setKnownViewerId,
} from "../profile-client-cache";

describe("Correção do flash do avatar após logout — SSR, API, Caches e Estado do Cliente", () => {
  it("Cenário 1 & 4 (SSR): Cookie hikari_signed_out=1 bloqueia resolução de sessão no SSR e força private, no-store", async () => {
    let getSessionCalls = 0;
    let markedPrivate = 0;
    let markedAnonRoot = 0;

    const sessionUser = await resolveRootSessionUserWithDeps({
      getRequest: () =>
        new Request("https://hikari.example/", {
          headers: {
            cookie:
              "__Host-grok-auth.session_token=valid-token; hikari_signed_out=1",
          },
        }),
      isRealAuthActive: () => true,
      getSession: async () => {
        getSessionCalls += 1;
        return {
          user: {
            id: "user-123",
            name: "Alice",
            email: "alice@example.com",
            image: "https://cdn.example/avatar.png",
          },
        };
      },
      loadProfile: async () => null,
      isAuthorizedAdminAccount: async () => false,
      markPrivate: () => {
        markedPrivate += 1;
      },
      markAnonymousRoot: () => {
        markedAnonRoot += 1;
      },
    });

    assert.equal(sessionUser, null);
    assert.equal(getSessionCalls, 0);
    assert.equal(markedPrivate, 1);
    assert.equal(markedAnonRoot, 0);
    assert.equal(
      hasSignedOutCookieInHeader("foo=bar; hikari_signed_out=1; theme=dark"),
      true,
    );
    assert.equal(hasSignedOutCookieInHeader("foo=bar; theme=dark"), false);
  });

  it("Cenário 2 (SSR): Sessão válida sem hikari_signed_out resolve o usuário autenticado normalmente", async () => {
    let markedPrivate = 0;
    const sessionUser = await resolveRootSessionUserWithDeps({
      getRequest: () =>
        new Request("https://hikari.example/", {
          headers: {
            cookie: "__Host-grok-auth.session_token=valid-token",
          },
        }),
      isRealAuthActive: () => true,
      getSession: async () => ({
        user: {
          id: "user-123",
          name: "Alice",
          email: "alice@example.com",
          image: "https://cdn.example/avatar.png",
        },
      }),
      loadProfile: async () => ({
        displayName: "Alice Hikari",
        nick: "alice_otaku",
        avatarUrl: "https://cdn.example/profile-avatar.webp",
        role: "user",
      }),
      isAuthorizedAdminAccount: async () => false,
      markPrivate: () => {
        markedPrivate += 1;
      },
      markAnonymousRoot: () => {},
    });

    assert.ok(sessionUser);
    assert.equal(sessionUser.id, "user-123");
    assert.equal(sessionUser.displayName, "Alice Hikari");
    assert.equal(
      sessionUser.profileImageUrl,
      "https://cdn.example/profile-avatar.webp",
    );
    assert.ok(markedPrivate >= 1);
  });

  it("API /api/auth/sign-out define hikari_signed_out=1, expira cookies extras/chunked e aplica Cache-Control private, no-store", async () => {
    const req = new Request("https://hikari.example/api/auth/sign-out", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie:
          "__Host-grok-auth.session_token=tok; __Host-grok-auth.session_data.0=chunk0; __Host-grok_gate_session=1",
      },
      body: "{}",
    });

    const res = await handleAuthPostRequest(req, {
      handler: async () =>
        new Response(JSON.stringify({ success: true }), {
          status: 200,
          headers: {
            "content-type": "application/json",
            "set-cookie":
              "__Host-grok-auth.session_token=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax",
          },
        }),
    });

    assert.equal(res.status, 200);
    assert.equal(
      res.headers.get("Cache-Control"),
      "private, no-cache, no-store, must-revalidate",
    );
    assert.equal(res.headers.get("CDN-Cache-Control"), "private, no-store");
    const cookies = res.headers.getSetCookie?.() ?? [];
    assert.ok(
      cookies.some((c) => c.startsWith("hikari_signed_out=1;")),
      `Esperado Set-Cookie hikari_signed_out=1, recebido: ${cookies.join(" | ")}`,
    );
    assert.ok(
      cookies.some((c) =>
        c.startsWith("__Host-grok-auth.session_data.0=;"),
      ),
      "Esperado expiração do cookie chunked session_data.0",
    );
    assert.ok(
      cookies.some((c) => c.startsWith("__Host-grok_gate_session=;")),
      "Esperado expiração do marcador de gate",
    );
  });

  it("API /api/auth/sign-in/email e /api/auth/callback/* limpam hikari_signed_out (Max-Age=0) no login", async () => {
    assert.match(
      getSignedOutSetCookieHeader(false, true),
      /^hikari_signed_out=; Path=\/; Max-Age=0; SameSite=Lax; Secure$/,
    );

    const signInReq = new Request("https://hikari.example/api/auth/sign-in/social", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    const signInRes = await handleAuthPostRequest(signInReq, {
      handler: async () =>
        new Response(JSON.stringify({ url: "https://accounts.google.com" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });
    const signInCookies = signInRes.headers.getSetCookie?.() ?? [];
    assert.ok(
      signInCookies.some(
        (c) => c.startsWith("hikari_signed_out=;") && c.includes("Max-Age=0"),
      ),
    );

    // Também garante que handleAuthGetRequest limpa hikari_signed_out em callbacks OAuth (302)
    const callbackReq = new Request(
      "https://hikari.example/api/auth/callback/google?code=abc&state=xyz",
      {
        method: "GET",
        headers: { cookie: "hikari_signed_out=1" },
      },
    );
    const callbackRes = await handleAuthGetRequest(callbackReq, {
      handler: async () =>
        new Response(null, {
          status: 302,
          headers: {
            location: "https://hikari.example/",
            "set-cookie":
              "__Host-grok-auth.session_token=new-tok; Path=/; HttpOnly; Secure; SameSite=Lax",
          },
        }),
    });
    assert.equal(callbackRes.status, 302);
    const callbackCookies = callbackRes.headers.getSetCookie?.() ?? [];
    assert.ok(
      callbackCookies.some(
        (c) => c.startsWith("hikari_signed_out=;") && c.includes("Max-Age=0"),
      ),
      "Esperado limpeza de hikari_signed_out no callback OAuth",
    );
  });

  it("invalidateAllProfileCaches remove todas as chaves hikari:profile-meta:* mesmo sem knownViewerId em memória", () => {
    const store = new Map<string, string>([
      [
        "hikari:profile-meta:orphan-user-1",
        JSON.stringify({
          image: "https://cdn.example/old.png",
          nick: "old_user",
          timestamp: Date.now(),
        }),
      ],
      [
        "hikari:profile-meta:orphan-user-2",
        JSON.stringify({
          image: "https://cdn.example/old2.png",
          nick: "old_user_2",
          timestamp: Date.now(),
        }),
      ],
      ["unrelated:key", "keep"],
    ]);
    const localMap = new Map<string, string>([
      ["hikari-account-email", "old@example.com"],
    ]);

    const prevWindow = (globalThis as { window?: unknown }).window;
    const prevSessionStorage = (globalThis as { sessionStorage?: unknown })
      .sessionStorage;

    const sessionShim = {
      get length() {
        return store.size;
      },
      key(i: number) {
        return Array.from(store.keys())[i] ?? null;
      },
      getItem(k: string) {
        return store.get(k) ?? null;
      },
      setItem(k: string, v: string) {
        store.set(k, String(v));
      },
      removeItem(k: string) {
        store.delete(k);
      },
      clear() {
        store.clear();
      },
    };
    const localShim = {
      getItem(k: string) {
        return localMap.get(k) ?? null;
      },
      setItem(k: string, v: string) {
        localMap.set(k, String(v));
      },
      removeItem(k: string) {
        localMap.delete(k);
      },
    };

    (globalThis as { window: unknown }).window = {
      sessionStorage: sessionShim,
      localStorage: localShim,
    };
    (globalThis as { sessionStorage: unknown }).sessionStorage = sessionShim;

    try {
      setKnownViewerId(null);
      setCachedProfileMeta("active-user", {
        image: "https://cdn.example/active.png",
        nick: "active",
      });
      assert.ok(getCachedProfileMeta("active-user"));

      invalidateAllProfileCaches();
      clearClientAdminAccessCache();

      assert.equal(store.has("hikari:profile-meta:orphan-user-1"), false);
      assert.equal(store.has("hikari:profile-meta:orphan-user-2"), false);
      assert.equal(store.has("hikari:profile-meta:active-user"), false);
      assert.equal(store.get("unrelated:key"), "keep");
      assert.equal(localMap.has("hikari-account-email"), false);
    } finally {
      (globalThis as { window?: unknown }).window = prevWindow;
      (globalThis as { sessionStorage?: unknown }).sessionStorage =
        prevSessionStorage;
    }
  });

  it("VITE_AUTH_ENABLED=true: Cenários 1 a 6 em useCurrentUserState + AuthMarkers + Better Auth store", () => {
    const script = `
      import React from "react";
      import { renderToString } from "react-dom/server";
      import assert from "node:assert/strict";
      import {
        InitialSessionUserContext,
        InitialSignedOutContext,
        useCurrentUserState,
      } from "./src/lib/auth/use-current-user.ts";
      import {
        clearSignedOutClientMarker,
        hasSignedOutClientMarker,
        markSignedOutClientMarker,
      } from "./src/lib/auth/auth-markers.ts";
      import { authClient, authEnabled, clearClientSessionAtom } from "./src/lib/auth/client.ts";

      assert.equal(authEnabled, true);

      const sStore = new Map();
      const lStore = new Map();
      let docCookie = "";
      globalThis.window = {
        location: { protocol: "https:", hostname: "hikaritv.cc.cd", origin: "https://hikaritv.cc.cd", href: "https://hikaritv.cc.cd/" },
        sessionStorage: {
          getItem: (k) => (sStore.has(k) ? sStore.get(k) : null),
          setItem: (k, v) => sStore.set(k, String(v)),
          removeItem: (k) => sStore.delete(k),
        },
        localStorage: {
          getItem: (k) => (lStore.has(k) ? lStore.get(k) : null),
          setItem: (k, v) => lStore.set(k, String(v)),
          removeItem: (k) => lStore.delete(k),
        },
        addEventListener() {},
        removeEventListener() {},
        dispatchEvent() { return true; },
      };
      globalThis.document = {
        visibilityState: "visible",
        addEventListener() {},
        removeEventListener() {},
        get cookie() { return docCookie; },
        set cookie(val) {
          const kv = String(val).split(";")[0];
          const [k, v] = kv.split("=");
          if (String(val).includes("Max-Age=0") || !v) {
            docCookie = "";
          } else {
            docCookie = k + "=" + v;
          }
        },
      };

      function HeaderAuthSlot({ hasClientBearer = false }) {
        const { user, isPending } = useCurrentUserState();
        const showSkeleton = Boolean(!user && isPending && hasClientBearer);
        if (user) {
          return React.createElement("div", { "data-state": "authenticated", "data-user-id": user.id }, "Avatar:" + user.displayName);
        }
        if (showSkeleton) {
          return React.createElement("div", { "data-state": "pending-skeleton" }, "Skeleton");
        }
        return React.createElement("div", { "data-state": "visitor" }, "Visitante");
      }

      // Cenário 1: Usuário deslogado carrega a Home (initialSessionUser = null, initialSignedOut = false, sem bearer)
      const htmlVisitor = renderToString(
        React.createElement(
          InitialSignedOutContext.Provider,
          { value: false },
          React.createElement(
            InitialSessionUserContext.Provider,
            { value: null },
            React.createElement(HeaderAuthSlot),
          ),
        ),
      );
      assert.ok(htmlVisitor.includes('data-state="visitor"'));
      assert.ok(!htmlVisitor.includes("Avatar:"));
      assert.ok(!htmlVisitor.includes("pending-skeleton"));

      // Cenário 2 & 6: Usuário autenticado carrega a Home e navega entre rotas com sessão ativa
      const alice = {
        id: "user-alice",
        displayName: "Alice",
        primaryEmail: "alice@example.com",
        profileImageUrl: "https://cdn.example/alice.webp",
        profileNick: "alice",
        isAdmin: false,
        isDevFallback: false,
      };
      const htmlAuthed = renderToString(
        React.createElement(
          InitialSignedOutContext.Provider,
          { value: false },
          React.createElement(
            InitialSessionUserContext.Provider,
            { value: alice },
            React.createElement(HeaderAuthSlot),
          ),
        ),
      );
      assert.ok(htmlAuthed.includes('data-state="authenticated"'));
      assert.ok(htmlAuthed.includes("Avatar:Alice"));

      // Cenário 3: Logout mantendo estado consistente na página (atom + marcador sincronizados)
      authClient.$store.atoms.session.set({
        data: { user: { id: "user-alice", name: "Alice", email: "alice@example.com", image: null }, session: { id: "s1" } },
        error: null,
        isPending: false,
        isRefetching: false,
      });
      clearClientSessionAtom();
      markSignedOutClientMarker();
      assert.equal(authClient.$store.atoms.session.get().data, null);
      assert.equal(authClient.$store.atoms.session.get().isPending, false);
      assert.equal(hasSignedOutClientMarker(), true);
      assert.equal(docCookie, "hikari_signed_out=1");

      // Cenário 4: Logout + reload — mesmo se contexto residual existisse, initialSignedOut=true garante visitante
      const htmlPostLogout = renderToString(
        React.createElement(
          InitialSignedOutContext.Provider,
          { value: true },
          React.createElement(
            InitialSessionUserContext.Provider,
            { value: alice },
            React.createElement(HeaderAuthSlot),
          ),
        ),
      );
      assert.ok(htmlPostLogout.includes('data-state="visitor"'));
      assert.ok(!htmlPostLogout.includes("Avatar:"));

      // Cenário 5: Novo login após estado deslogado limpa cookie e sessionStorage e restaura avatar
      clearSignedOutClientMarker();
      assert.equal(hasSignedOutClientMarker(), false);
      assert.equal(docCookie, "");

      // 5a) Reload imediato após redirect de login (SSR já entrega alice enquanto atom cliente está pending)
      authClient.$store.atoms.session.set({
        data: null,
        error: null,
        isPending: true,
        isRefetching: false,
      });
      const htmlReloginPending = renderToString(
        React.createElement(
          InitialSignedOutContext.Provider,
          { value: false },
          React.createElement(
            InitialSessionUserContext.Provider,
            { value: alice },
            React.createElement(HeaderAuthSlot),
          ),
        ),
      );
      assert.ok(htmlReloginPending.includes('data-state="authenticated"'));
      assert.ok(htmlReloginPending.includes("Avatar:Alice"));

      // 5b) Sessão confirmada no cliente após login SPA / getSession()
      authClient.$store.atoms.session.set({
        data: {
          user: {
            id: "user-alice",
            name: "Alice",
            email: "alice@example.com",
            image: "https://cdn.example/alice.webp",
          },
          session: { id: "s2" },
        },
        error: null,
        isPending: false,
        isRefetching: false,
      });
      const htmlRelogin = renderToString(
        React.createElement(
          InitialSignedOutContext.Provider,
          { value: false },
          React.createElement(
            InitialSessionUserContext.Provider,
            { value: alice },
            React.createElement(HeaderAuthSlot),
          ),
        ),
      );
      assert.ok(htmlRelogin.includes('data-state="authenticated"'));
      assert.ok(htmlRelogin.includes("Avatar:Alice"));
    `;

    execFileSync(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", script],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          VITE_AUTH_ENABLED: "true",
        },
        stdio: "pipe",
      },
    );
  });
});

// Garantir que renderToString está exercitado diretamente também
void renderToString;
void React;

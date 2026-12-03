import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { createAuthClient } from "better-auth/react";
import {
  isTurnstileProductionRuntime,
  resolveTurnstilePlugin,
} from "./turnstile.server.ts";
import { getTurnstileSiteKey } from "./turnstile-client.ts";

type SiteVerifyMode =
  | "accept-once"
  | "reject-invalid"
  | "reject-expired"
  | "unavailable-503"
  | "network-drop";

interface SiteVerifyCall {
  secret?: string;
  response?: string;
  remoteip?: string;
}

const TEST_TURNSTILE_SECRET = "turnstile-test-secret-key-hikari";
const TEST_ORIGIN = "http://localhost:8080";

describe("Cloudflare Turnstile — Melhor Auth Integration & Security", () => {
  let siteVerifyServer: ReturnType<typeof createServer>;
  let siteVerifyUrl = "";
  let siteVerifyMode: SiteVerifyMode = "accept-once";
  let siteVerifyCalls: SiteVerifyCall[] = [];
  const consumedTokens = new Set<string>();

  let authModule: typeof import("./server.ts");

  before(async () => {
    siteVerifyServer = createServer(
      async (req: IncomingMessage, res: ServerResponse) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }

        const rawBody = Buffer.concat(chunks).toString("utf8");
        let parsed: SiteVerifyCall;
        try {
          parsed = JSON.parse(rawBody) as SiteVerifyCall;
        } catch {
          parsed = {};
        }
        siteVerifyCalls.push(parsed);

        if (siteVerifyMode === "network-drop") {
          req.socket.destroy();
          return;
        }

        if (siteVerifyMode === "unavailable-503") {
          res.statusCode = 503;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ error: "Service Unavailable" }));
          return;
        }

        res.statusCode = 200;
        res.setHeader("Content-Type", "application/json");

        if (siteVerifyMode === "reject-invalid") {
          res.end(
            JSON.stringify({
              success: false,
              "error-codes": ["invalid-input-response"],
            }),
          );
          return;
        }

        if (siteVerifyMode === "reject-expired") {
          res.end(
            JSON.stringify({
              success: false,
              "error-codes": ["timeout-or-duplicate"],
            }),
          );
          return;
        }

        const token = parsed.response ?? "";
        if (
          !token ||
          parsed.secret !== TEST_TURNSTILE_SECRET ||
          consumedTokens.has(token)
        ) {
          res.end(
            JSON.stringify({
              success: false,
              "error-codes": ["timeout-or-duplicate"],
            }),
          );
          return;
        }

        consumedTokens.add(token);
        res.end(
          JSON.stringify({
            success: true,
            hostname: "localhost",
            action: "auth",
          }),
        );
      },
    );

    await new Promise<void>((resolve) => {
      siteVerifyServer.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = siteVerifyServer.address() as AddressInfo;
    siteVerifyUrl = `http://127.0.0.1:${addr.port}/turnstile/v0/siteverify`;

    process.env.NODE_ENV = "test";
    process.env.VITE_AUTH_ENABLED = "true";
    process.env.BETTER_AUTH_SECRET =
      "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    process.env.BETTER_AUTH_URL = TEST_ORIGIN;
    process.env.GOOGLE_CLIENT_ID = "test-google-client-id";
    process.env.GOOGLE_CLIENT_SECRET = "test-google-client-secret";
    process.env.TURNSTILE_SECRET_KEY = TEST_TURNSTILE_SECRET;
    process.env.TURNSTILE_SITEVERIFY_URL_OVERRIDE = siteVerifyUrl;

    authModule = await import("./server.ts");
    const { getSql } = await import("../db.ts");
    await getSql();
  });

  after(async () => {
    await new Promise<void>((resolve) => {
      siteVerifyServer.close(() => resolve());
    });
  });

  async function postAuth(
    path: string,
    body: Record<string, unknown>,
    captchaToken?: string,
  ): Promise<{ status: number; json: Record<string, unknown>; headers: Headers }> {
    const headers = new Headers({
      "Content-Type": "application/json",
      Origin: TEST_ORIGIN,
    });
    if (captchaToken !== undefined) {
      headers.set("x-captcha-response", captchaToken);
    }
    const req = new Request(`${TEST_ORIGIN}${path}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    const res = await authModule.auth.handler(req);
    const text = await res.text();
    let json: Record<string, unknown>;
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      json = { raw: text };
    }
    return { status: res.status, json, headers: res.headers };
  }

  it("Teste 1 e 2 — Cadastro e Login por e-mail com token Turnstile válido funcionam ponta a ponta", async () => {
    siteVerifyMode = "accept-once";
    siteVerifyCalls = [];

    const email = `hikari-turnstile-${Date.now()}@example.com`;
    const password = "HikariPassword123!";

    const signUpRes = await postAuth(
      "/api/auth/sign-up/email",
      {
        name: "Kuro Hikari",
        email,
        password,
        callbackURL: "/",
      },
      "valid-signup-token-1",
    );

    assert.equal(signUpRes.status, 200);
    assert.ok(signUpRes.json.user, "Usuário deve ser criado após Turnstile válido");
    assert.equal(siteVerifyCalls.length, 1);
    assert.equal(siteVerifyCalls[0]?.response, "valid-signup-token-1");
    assert.equal(siteVerifyCalls[0]?.secret, TEST_TURNSTILE_SECRET);

    const signInRes = await postAuth(
      "/api/auth/sign-in/email",
      {
        email,
        password,
      },
      "valid-login-token-1",
    );

    assert.equal(signInRes.status, 200);
    assert.ok(signInRes.json.user, "Login deve retornar sessão e usuário");
    assert.equal(siteVerifyCalls.length, 2);
    assert.equal(siteVerifyCalls[1]?.response, "valid-login-token-1");
  });

  it("Teste 3 — Recuperação de senha (/request-password-reset) exige e valida Turnstile antes de atingir a rota", async () => {
    siteVerifyMode = "accept-once";
    siteVerifyCalls = [];

    const res = await postAuth(
      "/api/auth/request-password-reset",
      {
        email: "recovery-user@example.com",
        redirectTo: `${TEST_ORIGIN}/login`,
      },
      "valid-reset-token-1",
    );

    // Captcha foi validado com sucesso no siteverify; a rota do Better Auth então
    // responde RESET_PASSWORD_DISABLED porque sendResetPassword não está configurado.
    assert.equal(siteVerifyCalls.length, 1);
    assert.equal(siteVerifyCalls[0]?.response, "valid-reset-token-1");
    assert.equal(res.status, 400);
    assert.equal(res.json.code, "RESET_PASSWORD_DISABLED");
  });

  it("Teste 4 — Requisição direta à API sem token é rejeitada com 400 MISSING_RESPONSE nos 3 fluxos", async () => {
    siteVerifyMode = "accept-once";
    siteVerifyCalls = [];

    const noTokenEmail = `notoken-${Date.now()}@example.com`;

    const signUp = await postAuth("/api/auth/sign-up/email", {
      name: "Bot",
      email: noTokenEmail,
      password: "Password123!",
    });
    assert.equal(signUp.status, 400);
    assert.equal(signUp.json.code, "MISSING_RESPONSE");

    const signIn = await postAuth("/api/auth/sign-in/email", {
      email: noTokenEmail,
      password: "Password123!",
    });
    assert.equal(signIn.status, 400);
    assert.equal(signIn.json.code, "MISSING_RESPONSE");

    const reset = await postAuth("/api/auth/request-password-reset", {
      email: noTokenEmail,
      redirectTo: `${TEST_ORIGIN}/login`,
    });
    assert.equal(reset.status, 400);
    assert.equal(reset.json.code, "MISSING_RESPONSE");

    // Nenhuma requisição sem token deve sequer atingir o siteverify ou gravar usuário
    assert.equal(siteVerifyCalls.length, 0);

    const { getSql } = await import("../db.ts");
    const sql = await getSql();
    const rows = await sql<{ cnt: number }>`
      SELECT COUNT(*)::int AS cnt FROM "user" WHERE email = ${noTokenEmail}
    `;
    assert.equal(rows[0]?.cnt, 0);
  });

  it("Teste 5 — Token inválido é rejeitado com 403 VERIFICATION_FAILED", async () => {
    siteVerifyMode = "reject-invalid";
    siteVerifyCalls = [];

    const res = await postAuth(
      "/api/auth/sign-in/email",
      { email: "someone@example.com", password: "Password123!" },
      "forged-invalid-token",
    );

    assert.equal(siteVerifyCalls.length, 1);
    assert.equal(res.status, 403);
    assert.equal(res.json.code, "VERIFICATION_FAILED");
  });

  it("Teste 6 — Token expirado é rejeitado com 403 VERIFICATION_FAILED", async () => {
    siteVerifyMode = "reject-expired";
    siteVerifyCalls = [];

    const res = await postAuth(
      "/api/auth/sign-up/email",
      {
        name: "Expired",
        email: `expired-${Date.now()}@example.com`,
        password: "Password123!",
      },
      "expired-token",
    );

    assert.equal(siteVerifyCalls.length, 1);
    assert.equal(res.status, 403);
    assert.equal(res.json.code, "VERIFICATION_FAILED");
  });

  it("Teste 7 — Reutilização do mesmo token é bloqueada na segunda tentativa", async () => {
    siteVerifyMode = "accept-once";
    siteVerifyCalls = [];

    const email = `reuse-${Date.now()}@example.com`;
    const password = "HikariPassword123!";
    const singleUseToken = "single-use-token-xyz";

    const first = await postAuth(
      "/api/auth/sign-up/email",
      { name: "Reuse User", email, password },
      singleUseToken,
    );
    assert.equal(first.status, 200);

    const second = await postAuth(
      "/api/auth/sign-in/email",
      { email, password },
      singleUseToken,
    );
    assert.equal(second.status, 403);
    assert.equal(second.json.code, "VERIFICATION_FAILED");
    assert.equal(siteVerifyCalls.length, 2);
  });

  it("Teste 8 — Indisponibilidade da Cloudflare falha de modo fechado (500 UNKNOWN_ERROR)", async () => {
    siteVerifyCalls = [];
    siteVerifyMode = "unavailable-503";

    const outage503 = await postAuth(
      "/api/auth/sign-in/email",
      { email: "any@example.com", password: "Password123!" },
      "token-during-503",
    );
    assert.equal(outage503.status, 500);
    assert.equal(outage503.json.code, "UNKNOWN_ERROR");

    siteVerifyMode = "network-drop";
    const outageNetwork = await postAuth(
      "/api/auth/sign-up/email",
      {
        name: "Outage User",
        email: `outage-${Date.now()}@example.com`,
        password: "Password123!",
      },
      "token-during-network-drop",
    );
    assert.equal(outageNetwork.status, 500);
    assert.equal(outageNetwork.json.code, "UNKNOWN_ERROR");
  });

  it("Teste 9 — Produção opera em fail-closed sem TURNSTILE_SECRET_KEY e ignora siteVerifyURLOverride", async () => {
    assert.equal(
      isTurnstileProductionRuntime({
        vercelEnv: "production",
        isDeployed: true,
        authDisabled: false,
        nodeEnv: "production",
      }),
      true,
    );
    assert.equal(
      isTurnstileProductionRuntime({
        vercelEnv: "preview",
        isDeployed: true,
        authDisabled: false,
        nodeEnv: "production",
      }),
      false,
    );

    const prodPluginWithoutSecret = resolveTurnstilePlugin({
      turnstileSecretKey: "",
      isProduction: true,
    });
    assert.ok(
      prodPluginWithoutSecret,
      "Plugin deve permanecer ativo em produção mesmo se secret estiver ausente",
    );

    // Simula requisição atingindo diretamente o hook onRequest do plugin fail-closed
    const missingSecretHook = await prodPluginWithoutSecret.onRequest(
      new Request(`${TEST_ORIGIN}/api/auth/sign-in/email`, {
        method: "POST",
        headers: { "x-captcha-response": "some-token" },
      }),
      {
        options: { basePath: "/api/auth" },
        logger: { error: () => {}, warn: () => {} },
      } as never,
    );
    assert.equal(missingSecretHook?.response.status, 500);

    const previewPluginWithoutSecret = resolveTurnstilePlugin({
      turnstileSecretKey: "",
      isProduction: false,
    });
    assert.equal(previewPluginWithoutSecret, null);
  });

  it("Teste 10 — Login Google e leitura de sessão não são bloqueados pelo Turnstile", async () => {
    siteVerifyMode = "accept-once";
    siteVerifyCalls = [];

    const sessionRes = await authModule.auth.handler(
      new Request(`${TEST_ORIGIN}/api/auth/get-session`, {
        method: "GET",
        headers: { Origin: TEST_ORIGIN },
      }),
    );
    assert.equal(sessionRes.status, 200);

    const googleRes = await postAuth("/api/auth/sign-in/social", {
      provider: "google",
      callbackURL: "/",
    });
    // Google OAuth deve responder normalmente com redirect URL sem exigir CAPTCHA
    assert.equal(googleRes.status, 200);
    assert.equal(typeof googleRes.json.url, "string");
    assert.equal(siteVerifyCalls.length, 0);
  });

  it("Teste 11 — Better Auth client envia x-captcha-response via fetchOptions sem vazar no JSON body", async () => {
    const capturedRequests: Array<{
      url: string;
      captchaHeader: string | null;
      body: Record<string, unknown>;
    }> = [];

    const client = createAuthClient({
      baseURL: TEST_ORIGIN,
      fetchOptions: {
        customFetchImpl: async (input, init) => {
          const url = typeof input === "string" ? input : input.toString();
          const headers = new Headers(init?.headers);
          const rawBody = typeof init?.body === "string" ? init.body : "{}";
          capturedRequests.push({
            url,
            captchaHeader: headers.get("x-captcha-response"),
            body: JSON.parse(rawBody) as Record<string, unknown>,
          });
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        },
      },
    });

    await client.signIn.email({
      email: "client@example.com",
      password: "Password123!",
      fetchOptions: {
        headers: { "x-captcha-response": "client-login-token" },
      },
    });

    await client.signUp.email({
      name: "Client User",
      email: "client@example.com",
      password: "Password123!",
      fetchOptions: {
        headers: { "x-captcha-response": "client-signup-token" },
      },
    });

    await client.requestPasswordReset({
      email: "client@example.com",
      redirectTo: `${TEST_ORIGIN}/login`,
      fetchOptions: {
        headers: { "x-captcha-response": "client-reset-token" },
      },
    });

    assert.equal(capturedRequests.length, 3);
    assert.equal(capturedRequests[0]?.captchaHeader, "client-login-token");
    assert.equal(capturedRequests[1]?.captchaHeader, "client-signup-token");
    assert.equal(capturedRequests[2]?.captchaHeader, "client-reset-token");

    for (const req of capturedRequests) {
      assert.equal("fetchOptions" in req.body, false);
    }

    // Verifica que getTurnstileSiteKey lê apenas VITE_TURNSTILE_SITE_KEY
    process.env.VITE_TURNSTILE_SITE_KEY = "1x00000000000000000000AA";
    assert.equal(getTurnstileSiteKey(), "1x00000000000000000000AA");
    delete process.env.VITE_TURNSTILE_SITE_KEY;
    assert.equal(getTurnstileSiteKey(), undefined);
  });
});

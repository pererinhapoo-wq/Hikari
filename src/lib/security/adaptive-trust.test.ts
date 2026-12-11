import { describe, it } from "node:test";
import assert from "node:assert/strict";

import cacheControlMiddleware from "../../../server/middleware/cache-control";
import {
  TRUST_COOKIE_INITIAL_TTL_SEC,
  TRUST_COOKIE_MAX_LIFETIME_SEC,
  TRUST_COOKIE_NAME,
  TRUST_COOKIE_RENEWAL_MIN_AGE_SEC,
  extractCookieValue,
  issueTrustToken,
  renewTrustToken,
  verifyTrustCookieFromRequest,
  verifyTrustToken,
  type TrustCookieKeyring,
} from "./trust-cookie.server";
import {
  ADAPTIVE_GATE_POLICIES,
  clearAuthFailureSignal,
  evaluateAdaptiveGate,
  isAuthEmailRateLimited,
  recordAuthFailureSignal,
} from "./adaptive-gate.server";
import { verifyTurnstileToken } from "@/lib/auth/turnstile.server";
import { handleTrustVerifyPost } from "@/routes/api/trust.verify";
import { handleTrustStatusGet } from "@/routes/api/trust.status";
import { verifySearchCrawlerRequest } from "./crawler-verify.server";
import { evaluateVisitorTrustStatus } from "./visitor-gate.server";
import { handleAuthPostRequest } from "@/routes/api/auth/$";
import { handleGetComments } from "@/routes/api/comments";
import { handleGetCommentUpdates } from "@/routes/api/comments.updates";
import { handleProgressGetRequest } from "@/routes/api/progress";
import { executeSearchCatalog } from "@/lib/api";
import {
  HIKARI_SSR_ANON_ANIME_HEADER,
  HIKARI_SSR_ANON_ROOT_HEADER,
  hasPlausibleHikariAuthCredential,
  hasPotentialAuthCredentials,
} from "@/lib/ssr-cache-policy";
import { resolveRootSessionUserWithDeps } from "@/lib/ssr-root-session.server";
import type { RedisEvalClient } from "@/lib/redis";
import type { Sql } from "@/lib/db";
import {
  ensureVisitorTrustVerified,
  extractAdaptiveChallengeFromError,
  getAdaptiveChallengeState,
  getVisitorTrustClientState,
  isAdaptiveChallengeCode,
  recheckVisitorTrustIfExpired,
  resetVisitorGateClientStateForTests,
  settleAdaptiveTrustChallenge,
} from "./adaptive-challenge-client";

const TEST_TRUST_SECRET = "hikari-test-trust-secret-key-0123456789abcdef";
const TEST_OLD_SECRET = "hikari-test-old-rotated-secret-0123456789abcdef";
const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const MOBILE_UA =
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";
const SCRIPT_UA = "curl/8.7.1";

class FakeSecurityRedis implements RedisEvalClient {
  private values = new Map<string, { val: string | number; expiresAtMs: number }>();

  async eval<TArgs extends unknown[], TData = unknown>(
    script: string,
    keys: string[],
    args: TArgs,
  ): Promise<TData> {
    const nowMs = Date.now();
    // Cleanup expired
    for (const [k, entry] of this.values.entries()) {
      if (entry.expiresAtMs <= nowMs) this.values.delete(k);
    }

    if (script.includes("SET', keys[1], '1'") || (keys.length === 1 && args.length === 1)) {
      // SECURITY_REVOKE_JTI_SCRIPT
      const ttlSec = Math.max(60, Number(args[0] ?? 60));
      this.values.set(keys[0], { val: "1", expiresAtMs: nowMs + ttlSec * 1000 });
      return 1 as TData;
    }

    // SECURITY_GATE_ATOMIC_SCRIPT: keys = [revokedKey, primaryKey, secondaryKey]
    // args = [checkRevoked, windowSec, weight]
    const revokedKey = keys[0];
    const primaryKey = keys[1];
    const secondaryKey = keys[2];
    const checkRevoked = Number(args[0] ?? 0) === 1;
    const windowSec = Math.max(1, Number(args[1] ?? 60));
    const weight = Math.max(0, Number(args[2] ?? 1));

    const revoked =
      checkRevoked &&
      revokedKey &&
      revokedKey !== "__none__" &&
      this.values.has(revokedKey)
        ? 1
        : 0;

    const track = (key: string | undefined): [number, number] => {
      if (!key || key === "__none__") return [0, windowSec];
      const existing = this.values.get(key);
      if (weight <= 0) {
        if (!existing) return [0, windowSec];
        return [
          Number(existing.val) || 0,
          Math.max(1, Math.ceil((existing.expiresAtMs - nowMs) / 1000)),
        ];
      }
      if (!existing) {
        this.values.set(key, {
          val: weight,
          expiresAtMs: nowMs + windowSec * 1000,
        });
        return [weight, windowSec];
      }
      const next = (Number(existing.val) || 0) + weight;
      existing.val = next;
      return [
        next,
        Math.max(1, Math.ceil((existing.expiresAtMs - nowMs) / 1000)),
      ];
    };

    const [pCount, pTtl] = track(primaryKey);
    const [sCount, sTtl] = track(secondaryKey);
    return [revoked, pCount, pTtl, sCount, sTtl] as TData;
  }

  async del(...keys: string[]): Promise<number> {
    let deleted = 0;
    for (const k of keys) {
      if (this.values.delete(k)) deleted += 1;
    }
    return deleted;
  }

  hasKey(key: string): boolean {
    const item = this.values.get(key);
    return Boolean(item && item.expiresAtMs > Date.now());
  }
}

class BrokenRedis implements RedisEvalClient {
  async eval<TArgs extends unknown[], TData = unknown>(
    _script: string,
    _keys: string[],
    _args: TArgs,
  ): Promise<TData> {
    throw new Error("ECONNREFUSED: Redis unavailable");
  }
  async del(): Promise<number> {
    throw new Error("ECONNREFUSED: Redis unavailable");
  }
}

describe("Proteção Adaptativa e Navegadores Confiáveis — Hikari Principal", () => {
  describe("Grupo 1 — Cookie de confiança (__Host-hikari_trust)", () => {
    it("1. Emite cookie __Host-hikari_trust seguro após Turnstile válido", async () => {
      const redis = new FakeSecurityRedis();
      const req = new Request("https://hikaritv.cc.cd/api/trust/verify", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://hikaritv.cc.cd",
          "Sec-Fetch-Site": "same-origin",
          "User-Agent": BROWSER_UA,
          "x-vercel-forwarded-for": "198.51.100.10",
        },
        body: JSON.stringify({ token: "turnstile-valid-token" }),
      });

      const res = await handleTrustVerifyPost(req, {
        secretOverride: TEST_TRUST_SECRET,
        evaluateGateFn: (input) =>
          evaluateAdaptiveGate({ ...input, redisOverride: redis }),
        verifyTurnstileFn: async () => ({
          ok: true,
          code: "OK",
          action: "trust_challenge",
          hostname: "hikaritv.cc.cd",
        }),
      });

      assert.equal(res.status, 200);
      const body = (await res.json()) as { ok: boolean; trustIssued: boolean };
      assert.equal(body.ok, true);
      assert.equal(body.trustIssued, true);

      const setCookie = res.headers.get("set-cookie") ?? "";
      assert.match(setCookie, /^__Host-hikari_trust=/);
      assert.match(setCookie, /HttpOnly/);
      assert.match(setCookie, /Secure/);
      assert.match(setCookie, /SameSite=Lax/);
      assert.match(setCookie, /Path=\//);
      assert.equal(/Domain=/i.test(setCookie), false);
      assert.match(
        (res.headers.get("cache-control") ?? "").toLowerCase(),
        /private.*no-store/,
      );
    });

    it("2. Valida assinatura HMAC-SHA256 e reconhece cookie legítimo sem consultar banco", async () => {
      const nowSec = 1_760_000_000;
      const issued = issueTrustToken({
        userAgent: BROWSER_UA,
        nowSec,
        secretOverride: TEST_TRUST_SECRET,
      });
      assert.ok(issued);

      const verified = verifyTrustToken(issued.token, {
        nowSec: nowSec + 120,
        userAgent: BROWSER_UA,
        secretOverride: TEST_TRUST_SECRET,
      });
      assert.equal(verified.status, "valid");
      if (verified.status === "valid") {
        assert.equal(verified.payload.jti, issued.payload.jti);
        assert.equal(verified.uaMismatch, "none");
        assert.equal(verified.shouldRenew, false);
      }

      const wrongSecretCheck = verifyTrustToken(issued.token, {
        nowSec: nowSec + 120,
        secretOverride: TEST_OLD_SECRET,
      });
      assert.equal(wrongSecretCheck.status, "invalid_signature");
    });

    it("3. Detecta cookie adulterado e dispara STEP_UP_REQUIRED com limite rígido", async () => {
      const nowSec = Math.floor(Date.now() / 1000);
      const issued = issueTrustToken({
        userAgent: BROWSER_UA,
        nowSec,
        secretOverride: TEST_TRUST_SECRET,
      });
      assert.ok(issued);

      const parts = issued.token.split(".");
      const tamperedPayload = Buffer.from(
        JSON.stringify({ ...issued.payload, jti: "tampered-jti-value" }),
        "utf8",
      ).toString("base64url");
      const tamperedToken = `${parts[0]}.${tamperedPayload}.${parts[2]}`;

      const verified = verifyTrustToken(tamperedToken, {
        nowSec,
        userAgent: BROWSER_UA,
        secretOverride: TEST_TRUST_SECRET,
      });
      assert.equal(verified.status, "invalid_signature");

      const redis = new FakeSecurityRedis();
      const tamperedLimit = Math.max(
        3,
        Math.floor(ADAPTIVE_GATE_POLICIES.comments_write.untrustedStepUpAt! * 0.3),
      );
      let stepUpDecision = null;
      for (let i = 1; i <= tamperedLimit + 1; i++) {
        stepUpDecision = await evaluateAdaptiveGate({
          request: new Request("https://hikaritv.cc.cd/api/comments", {
            headers: {
              Cookie: `${TRUST_COOKIE_NAME}=${encodeURIComponent(tamperedToken)}`,
              "User-Agent": BROWSER_UA,
              "x-vercel-forwarded-for": "198.51.100.33",
            },
          }),
          scope: "comments_write",
          redisOverride: redis,
          secretOverride: TEST_TRUST_SECRET,
        });
      }
      assert.equal(stepUpDecision?.status, "step_up");
      assert.equal(stepUpDecision?.code, "STEP_UP_REQUIRED");
      assert.equal(stepUpDecision?.trustStatus, "tampered");
    });

    it("4. Expira estritamente em 7 dias sem estender validade por renovação silenciosa", () => {
      assert.equal(TRUST_COOKIE_INITIAL_TTL_SEC, 7 * 24 * 60 * 60);
      assert.equal(TRUST_COOKIE_MAX_LIFETIME_SEC, TRUST_COOKIE_INITIAL_TTL_SEC);

      const t0 = 1_760_000_000;
      const issued = issueTrustToken({
        userAgent: BROWSER_UA,
        nowSec: t0,
        secretOverride: TEST_TRUST_SECRET,
      });
      assert.ok(issued);
      assert.equal(issued.maxAgeSec, 7 * 24 * 60 * 60);

      // Durante os 7 dias (incluindo após 48h): válido e sem renovação silenciosa
      const before48h = verifyTrustToken(issued.token, {
        nowSec: t0 + TRUST_COOKIE_RENEWAL_MIN_AGE_SEC - 10,
        userAgent: BROWSER_UA,
        secretOverride: TEST_TRUST_SECRET,
      });
      assert.equal(before48h.status, "valid");
      if (before48h.status === "valid") assert.equal(before48h.shouldRenew, false);

      const after48h = verifyTrustToken(issued.token, {
        nowSec: t0 + TRUST_COOKIE_RENEWAL_MIN_AGE_SEC + 60,
        userAgent: BROWSER_UA,
        secretOverride: TEST_TRUST_SECRET,
      });
      assert.equal(after48h.status, "valid");
      if (after48h.status === "valid") {
        assert.equal(after48h.shouldRenew, false);
        const renewed = renewTrustToken(after48h, {
          nowSec: t0 + TRUST_COOKIE_RENEWAL_MIN_AGE_SEC + 60,
          userAgent: BROWSER_UA,
          secretOverride: TEST_TRUST_SECRET,
        });
        assert.equal(renewed, null);
      }

      // Mesmo a 1 segundo de completar 7 dias ainda é válido
      const rightBefore7d = verifyTrustToken(issued.token, {
        nowSec: t0 + 7 * 24 * 60 * 60 - 1,
        userAgent: BROWSER_UA,
        secretOverride: TEST_TRUST_SECRET,
      });
      assert.equal(rightBefore7d.status, "valid");

      // Exatamente aos 7 dias após a aprovação: expirado e exige novo Turnstile
      const expiredAt7d = verifyTrustToken(issued.token, {
        nowSec: t0 + 7 * 24 * 60 * 60,
        userAgent: BROWSER_UA,
        secretOverride: TEST_TRUST_SECRET,
      });
      assert.equal(expiredAt7d.status, "expired");

      // Mesmo que um token tente carregar exp > ciat + 7d, o teto estrito de 7 dias bloqueia
      const forgedLongExp = issueTrustToken({
        userAgent: BROWSER_UA,
        challengeIssuedAtSec: t0,
        nowSec: t0 + 6 * 24 * 60 * 60,
        ttlSec: 30 * 24 * 60 * 60,
        secretOverride: TEST_TRUST_SECRET,
      });
      assert.ok(forgedLongExp);
      assert.equal(forgedLongExp.payload.exp, t0 + 7 * 24 * 60 * 60);
      const expiredHard7d = verifyTrustToken(forgedLongExp.token, {
        nowSec: t0 + 7 * 24 * 60 * 60,
        userAgent: BROWSER_UA,
        secretOverride: TEST_TRUST_SECRET,
      });
      assert.equal(expiredHard7d.status, "expired");
    });

    it("5. Cookie ausente retorna untrusted sem bloquear primeira visita normal", async () => {
      const redis = new FakeSecurityRedis();
      const decision = await evaluateAdaptiveGate({
        request: new Request("https://hikaritv.cc.cd/api/comments", {
          headers: {
            "User-Agent": BROWSER_UA,
            "x-vercel-forwarded-for": "198.51.100.55",
          },
        }),
        scope: "comments_read",
        redisOverride: redis,
        secretOverride: TEST_TRUST_SECRET,
      });
      assert.equal(decision.status, "allow");
      assert.equal(decision.trustStatus, "untrusted");
    });

    it("6. Ausência de HIKARI_TRUST_COOKIE_SECRET desativa emissão com segurança sem quebrar catálogo", async () => {
      const issued = issueTrustToken({
        userAgent: BROWSER_UA,
        secretOverride: "",
      });
      assert.equal(issued, null);

      const verified = verifyTrustCookieFromRequest(
        new Request("https://hikaritv.cc.cd/", {
          headers: { Cookie: `${TRUST_COOKIE_NAME}=v1.abc.def` },
        }),
        { secretOverride: "" },
      );
      assert.equal(verified.status, "unconfigured");

      const redis = new FakeSecurityRedis();
      const decisionNoCookie = await evaluateAdaptiveGate({
        request: new Request("https://hikaritv.cc.cd/api/comments", {
          headers: { "x-vercel-forwarded-for": "198.51.100.66" },
        }),
        scope: "comments_read",
        redisOverride: redis,
        secretOverride: "",
      });
      assert.equal(decisionNoCookie.status, "allow");
      assert.equal(decisionNoCookie.trustStatus, "untrusted");

      const decisionWithCookie = await evaluateAdaptiveGate({
        request: new Request("https://hikaritv.cc.cd/api/comments", {
          headers: {
            Cookie: `${TRUST_COOKIE_NAME}=v1.abc.def`,
            "x-vercel-forwarded-for": "198.51.100.66",
          },
        }),
        scope: "comments_read",
        redisOverride: redis,
        secretOverride: "",
      });
      assert.equal(decisionWithCookie.status, "allow");
      assert.equal(decisionWithCookie.trustStatus, "unconfigured");
    });

    it("7. Suporta rotação de chaves via kid e keyring com chave anterior", () => {
      const oldIssued = issueTrustToken({
        userAgent: BROWSER_UA,
        nowSec: 1_760_000_000,
        secretOverride: TEST_OLD_SECRET,
        keyringOverride: {
          activeKid: "k0",
          keys: { k0: TEST_OLD_SECRET },
        },
      });
      assert.ok(oldIssued);

      const rotatedKeyring: TrustCookieKeyring = {
        activeKid: "k1",
        keys: {
          k1: TEST_TRUST_SECRET,
          k0: TEST_OLD_SECRET,
        },
      };

      const verifiedOldWithNewKeyring = verifyTrustToken(oldIssued.token, {
        nowSec: 1_760_000_100,
        userAgent: BROWSER_UA,
        keyringOverride: rotatedKeyring,
      });
      assert.equal(verifiedOldWithNewKeyring.status, "valid");

      const newlyIssued = issueTrustToken({
        userAgent: BROWSER_UA,
        nowSec: 1_760_000_100,
        keyringOverride: rotatedKeyring,
      });
      assert.ok(newlyIssued);
      assert.equal(newlyIssued.payload.kid, "k1");
    });
  });

  describe("Grupo 2 — Cloudflare Turnstile", () => {
    it("8. Aceita token Turnstile válido e confirma action esperada", async () => {
      const result = await verifyTurnstileToken({
        token: "valid-token",
        secretKey: "test-secret",
        expectedAction: "trust_challenge",
        fetchFn: async () =>
          Response.json({
            success: true,
            action: "trust_challenge",
            hostname: "hikaritv.cc.cd",
          }),
      });
      assert.equal(result.ok, true);
      if (result.ok) {
        assert.equal(result.code, "OK");
        assert.equal(result.action, "trust_challenge");
      }
    });

    it("9. Rejeita token inválido com 403 e não emite cookie em /api/trust/verify", async () => {
      const redis = new FakeSecurityRedis();
      const res = await handleTrustVerifyPost(
        new Request("https://hikaritv.cc.cd/api/trust/verify", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://hikaritv.cc.cd",
          },
          body: JSON.stringify({ token: "bad-token" }),
        }),
        {
          secretOverride: TEST_TRUST_SECRET,
          evaluateGateFn: (input) =>
            evaluateAdaptiveGate({ ...input, redisOverride: redis }),
          verifyTurnstileFn: () =>
            verifyTurnstileToken({
              token: "bad-token",
              secretKey: "test-secret",
              fetchFn: async () =>
                Response.json({
                  success: false,
                  "error-codes": ["invalid-input-response"],
                }),
            }),
        },
      );
      assert.equal(res.status, 403);
      assert.equal(res.headers.get("set-cookie"), null);
    });

    it("10. Rejeita token expirado (timeout-or-duplicate) com 403", async () => {
      const result = await verifyTurnstileToken({
        token: "expired-token",
        secretKey: "test-secret",
        fetchFn: async () =>
          Response.json({
            success: false,
            "error-codes": ["timeout-or-duplicate"],
          }),
      });
      assert.equal(result.ok, false);
      if (!result.ok) {
        assert.equal(result.code, "VERIFICATION_FAILED");
        assert.equal(result.status, 403);
      }
    });

    it("11. Rejeita token reutilizado na segunda tentativa e não emite cookie", async () => {
      let used = false;
      const siteverifyFetch: typeof fetch = async () => {
        if (!used) {
          used = true;
          return Response.json({ success: true, action: "trust_challenge" });
        }
        return Response.json({
          success: false,
          "error-codes": ["timeout-or-duplicate"],
        });
      };

      const makeReq = () =>
        new Request("https://hikaritv.cc.cd/api/trust/verify", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://hikaritv.cc.cd",
          },
          body: JSON.stringify({ token: "single-use-token" }),
        });

      const first = await handleTrustVerifyPost(makeReq(), {
        secretOverride: TEST_TRUST_SECRET,
        evaluateGateFn: async () => ({
          status: "allow",
          trustStatus: "untrusted",
          shouldRenewTrust: false,
          redisAvailable: true,
        }),
        verifyTurnstileFn: (input) =>
          verifyTurnstileToken({
            ...input,
            secretKey: "test-secret",
            fetchFn: siteverifyFetch,
          }),
      });
      assert.equal(first.status, 200);
      assert.ok(first.headers.get("set-cookie"));

      const second = await handleTrustVerifyPost(makeReq(), {
        secretOverride: TEST_TRUST_SECRET,
        evaluateGateFn: async () => ({
          status: "allow",
          trustStatus: "untrusted",
          shouldRenewTrust: false,
          redisAvailable: true,
        }),
        verifyTurnstileFn: (input) =>
          verifyTurnstileToken({
            ...input,
            secretKey: "test-secret",
            fetchFn: siteverifyFetch,
          }),
      });
      assert.equal(second.status, 403);
      assert.equal(second.headers.get("set-cookie"), null);
    });

    it("12. Falha fechado (503 CLOUDFLARE_UNAVAILABLE) quando Cloudflare Siteverify cai", async () => {
      const res = await verifyTurnstileToken({
        token: "some-token",
        secretKey: "test-secret",
        fetchFn: async () => new Response("Service Unavailable", { status: 503 }),
      });
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.code, "CLOUDFLARE_UNAVAILABLE");
        assert.equal(res.status, 503);
      }
    });
  });

  describe("Grupo 3 — Abuso e proteção adaptativa", () => {
    it("13. Rajada sem cookie aciona 403 CHALLENGE_REQUIRED e depois 429 RATE_LIMITED", async () => {
      const redis = new FakeSecurityRedis();
      const policy = ADAPTIVE_GATE_POLICIES.search_users;
      const makeReq = () =>
        new Request("https://hikaritv.cc.cd/api/search", {
          headers: {
            "User-Agent": BROWSER_UA,
            "x-vercel-forwarded-for": "203.0.113.10",
          },
        });

      let challengeDecision = null;
      for (let i = 1; i <= policy.untrustedStepUpAt! + 1; i++) {
        challengeDecision = await evaluateAdaptiveGate({
          request: makeReq(),
          scope: "search_users",
          redisOverride: redis,
          secretOverride: TEST_TRUST_SECRET,
        });
      }
      assert.equal(challengeDecision?.status, "step_up");
      assert.equal(challengeDecision?.code, "CHALLENGE_REQUIRED");
      assert.equal(challengeDecision?.httpStatus, 403);

      let hardLimitDecision = null;
      for (let i = policy.untrustedStepUpAt! + 2; i <= policy.untrustedHardLimitAt + 1; i++) {
        hardLimitDecision = await evaluateAdaptiveGate({
          request: makeReq(),
          scope: "search_users",
          redisOverride: redis,
          secretOverride: TEST_TRUST_SECRET,
        });
      }
      assert.equal(hardLimitDecision?.status, "rate_limited");
      assert.equal(hardLimitDecision?.code, "RATE_LIMITED");
      assert.equal(hardLimitDecision?.httpStatus, 429);
    });

    it("14. Cookie válido compartilhado por automação sofre revogação do jti no Redis", async () => {
      const redis = new FakeSecurityRedis();
      const issued = issueTrustToken({
        userAgent: BROWSER_UA,
        secretOverride: TEST_TRUST_SECRET,
      });
      assert.ok(issued);

      const policy = ADAPTIVE_GATE_POLICIES.comments_write;
      const burstLimit = Math.ceil(policy.trustedLimitAt * 1.25) + 1;
      let last = null;
      for (let i = 1; i <= burstLimit; i++) {
        last = await evaluateAdaptiveGate({
          request: new Request("https://hikaritv.cc.cd/api/comments", {
            headers: {
              Cookie: `${TRUST_COOKIE_NAME}=${encodeURIComponent(issued.token)}`,
              "User-Agent": BROWSER_UA,
              "x-vercel-forwarded-for": `203.0.113.${(i % 200) + 1}`,
            },
          }),
          scope: "comments_write",
          redisOverride: redis,
          secretOverride: TEST_TRUST_SECRET,
        });
      }
      assert.equal(last?.status, "step_up");
      assert.equal(last?.code, "STEP_UP_REQUIRED");

      // Próxima tentativa com esse jti já está revogada no Redis mesmo de IP novo
      await new Promise((r) => setTimeout(r, 10));
      const next = await evaluateAdaptiveGate({
        request: new Request("https://hikaritv.cc.cd/api/comments", {
          headers: {
            Cookie: `${TRUST_COOKIE_NAME}=${encodeURIComponent(issued.token)}`,
            "User-Agent": BROWSER_UA,
            "x-vercel-forwarded-for": "198.51.100.250",
          },
        }),
        scope: "comments_write",
        redisOverride: redis,
        secretOverride: TEST_TRUST_SECRET,
      });
      assert.equal(next.status, "step_up");
      assert.equal(next.trustStatus, "revoked");
    });

    it("15. Mudança drástica de User-Agent exige step-up; variação menor mantém confiança", async () => {
      const redis = new FakeSecurityRedis();
      const issued = issueTrustToken({
        userAgent: BROWSER_UA,
        secretOverride: TEST_TRUST_SECRET,
      });
      assert.ok(issued);

      const minorChange = await evaluateAdaptiveGate({
        request: new Request("https://hikaritv.cc.cd/api/comments", {
          headers: {
            Cookie: `${TRUST_COOKIE_NAME}=${encodeURIComponent(issued.token)}`,
            "User-Agent": MOBILE_UA,
            "x-vercel-forwarded-for": "203.0.113.70",
          },
        }),
        scope: "comments_read",
        redisOverride: redis,
        secretOverride: TEST_TRUST_SECRET,
      });
      assert.equal(minorChange.status, "allow");
      assert.equal(minorChange.trustStatus, "trusted");

      const drasticChange = await evaluateAdaptiveGate({
        request: new Request("https://hikaritv.cc.cd/api/comments", {
          headers: {
            Cookie: `${TRUST_COOKIE_NAME}=${encodeURIComponent(issued.token)}`,
            "User-Agent": SCRIPT_UA,
            "x-vercel-forwarded-for": "203.0.113.70",
          },
        }),
        scope: "comments_read",
        redisOverride: redis,
        secretOverride: TEST_TRUST_SECRET,
      });
      assert.equal(drasticChange.status, "step_up");
      assert.equal(drasticChange.code, "STEP_UP_REQUIRED");
      assert.equal(drasticChange.trustStatus, "revoked");
    });

    it("16. Falhas repetidas de login revogam o jti e bloqueiam força bruta por e-mail normalizado", async () => {
      const redis = new FakeSecurityRedis();
      const issued = issueTrustToken({
        userAgent: BROWSER_UA,
        secretOverride: TEST_TRUST_SECRET,
      });
      assert.ok(issued);

      const req = new Request("https://hikaritv.cc.cd/api/auth/sign-in/email", {
        method: "POST",
        headers: {
          Cookie: `${TRUST_COOKIE_NAME}=${encodeURIComponent(issued.token)}`,
          "User-Agent": BROWSER_UA,
          "x-vercel-forwarded-for": "203.0.113.88",
        },
      });

      for (let i = 1; i <= 8; i++) {
        await recordAuthFailureSignal({
          request: req,
          email: "  Usuario.Teste@Example.com ",
          redisOverride: redis,
          secretOverride: TEST_TRUST_SECRET,
        });
      }

      const emailLimit = await isAuthEmailRateLimited("usuario.teste@example.com", {
        redisOverride: redis,
      });
      assert.equal(emailLimit.limited, true);

      const gateAfterAuthAbuse = await evaluateAdaptiveGate({
        request: req,
        scope: "comments_read",
        redisOverride: redis,
        secretOverride: TEST_TRUST_SECRET,
      });
      assert.equal(gateAfterAuthAbuse.status, "step_up");
      assert.equal(gateAfterAuthAbuse.trustStatus, "revoked");

      await clearAuthFailureSignal("usuario.teste@example.com", {
        redisOverride: redis,
      });
      const cleared = await isAuthEmailRateLimited("usuario.teste@example.com", {
        redisOverride: redis,
      });
      assert.equal(cleared.limited, false);
    });

    it("17. Indisponibilidade do Redis mantém catálogo fail-open e não relaxa confiança", async () => {
      const brokenRedis = new BrokenRedis();
      const memFallback = new Map<string, { count: number; expiresAtMs: number }>();

      const catalogRead = await evaluateAdaptiveGate({
        request: new Request("https://hikaritv.cc.cd/api/comments", {
          headers: { "x-vercel-forwarded-for": "203.0.113.99" },
        }),
        scope: "comments_read",
        redisOverride: brokenRedis,
        inMemoryFallbackStore: memFallback,
        secretOverride: TEST_TRUST_SECRET,
      });
      assert.equal(catalogRead.status, "allow");
      assert.equal(catalogRead.redisAvailable, false);
      assert.equal(catalogRead.shouldRenewTrust, false);

      // Auth ainda bloqueia em memória quando ultrapassa untrustedHardLimitAt mesmo sem Redis
      const authPolicy = ADAPTIVE_GATE_POLICIES.auth_attempt;
      let blocked = null;
      for (let i = 1; i <= authPolicy.untrustedHardLimitAt + 1; i++) {
        blocked = await evaluateAdaptiveGate({
          request: new Request("https://hikaritv.cc.cd/api/auth/sign-in/email", {
            headers: { "x-vercel-forwarded-for": "203.0.113.99" },
          }),
          scope: "auth_attempt",
          redisOverride: brokenRedis,
          inMemoryFallbackStore: memFallback,
          secretOverride: TEST_TRUST_SECRET,
        });
      }
      assert.equal(blocked?.status, "rate_limited");
      assert.equal(blocked?.httpStatus, 429);
    });
  });

  describe("Grupo 4 — SSR, CDN e cache público", () => {
    it("18-21. GET / e /anime/:id com ou sem __Host-hikari_trust preservam cache CDN sem Set-Cookie e sem Vary: Cookie", async () => {
      const issued = issueTrustToken({
        userAgent: BROWSER_UA,
        secretOverride: TEST_TRUST_SECRET,
      });
      assert.ok(issued);

      const renderAnonHtml = () =>
        "<!doctype html><html><head><title>Hikari</title></head><body>Catálogo público</body></html>";

      for (const path of ["/", "/anime/21"]) {
        for (const withTrust of [false, true]) {
          const headers: Headers = new Headers({
            Accept: "text/html",
            ...(withTrust
              ? {
                  Cookie: `${TRUST_COOKIE_NAME}=${encodeURIComponent(issued.token)}`,
                }
              : {}),
          });

          assert.equal(hasPotentialAuthCredentials(headers), false);

          const res = (await cacheControlMiddleware(
            {
              url: new URL(`https://hikaritv.cc.cd${path}`),
              req: { method: "GET", headers },
            },
            async () =>
              new Response(renderAnonHtml(), {
                status: 200,
                headers: {
                  "Content-Type": "text/html; charset=utf-8",
                  [HIKARI_SSR_ANON_ROOT_HEADER]: "1",
                  ...(path.startsWith("/anime/")
                    ? { [HIKARI_SSR_ANON_ANIME_HEADER]: "1" }
                    : {}),
                },
              }),
          )) as Response;

          const cc = (res.headers.get("Cache-Control") ?? "").toLowerCase();
          const cdnCc = (res.headers.get("CDN-Cache-Control") ?? "").toLowerCase();
          const vary = (res.headers.get("Vary") ?? "").toLowerCase();

          assert.match(cc, /public/);
          assert.match(cc, /s-maxage=/);
          assert.match(cdnCc, /public/);
          assert.match(cdnCc, /s-maxage=/);
          assert.equal(res.headers.get("set-cookie"), null);
          assert.equal(vary.includes("cookie"), false);
          assert.match(vary, /accept-encoding/);
        }
      }
    });

    it("22-23. session_token=foo e Bearer foo mantêm private no-store mas evitam Better Auth/Neon", async () => {
      for (const fakeHeaders of [
        new Headers({ Cookie: "better-auth.session_token=foo" }),
        new Headers({ Authorization: "Bearer foo" }),
      ]) {
        assert.equal(hasPotentialAuthCredentials(fakeHeaders), true);
        assert.equal(hasPlausibleHikariAuthCredential(fakeHeaders), false);

        let getSessionCalls = 0;
        let profileQueryCalls = 0;
        let markedPrivate = false;
        let markedAnon = false;
        let implausibleReported = false;

        const user = await resolveRootSessionUserWithDeps({
          isRealAuthActive: () => true,
          hasPlausibleCredentials: hasPlausibleHikariAuthCredential,
          onImplausibleCredentials: () => {
            implausibleReported = true;
          },
          getRequest: () =>
            new Request("https://hikaritv.cc.cd/", { headers: fakeHeaders }),
          getSession: async () => {
            getSessionCalls += 1;
            return null;
          },
          loadProfile: async () => {
            profileQueryCalls += 1;
            return null;
          },
          isAuthorizedAdminAccount: async () => false,
          markPrivate: () => {
            markedPrivate = true;
          },
          markAnonymousRoot: () => {
            markedAnon = true;
          },
        });

        assert.equal(user, null);
        assert.equal(markedPrivate, true);
        assert.equal(markedAnon, false);
        assert.equal(implausibleReported, true);
        assert.equal(getSessionCalls, 0);
        assert.equal(profileQueryCalls, 0);
      }

      // Sessão real plausível ainda passa pelo critério
      assert.equal(
        hasPlausibleHikariAuthCredential(
          new Headers({
            Cookie:
              "__Host-grok-auth.session_token=tok_1234567890abcdef1234567890.hmacsig1234567890abcdefghijklmnopqrstuvwxyz",
          }),
        ),
        true,
      );
      assert.equal(
        hasPlausibleHikariAuthCredential(
          new Headers({
            Authorization: "Bearer tok_1234567890abcdef1234567890",
          }),
        ),
        true,
      );
    });
  });

  describe("Grupo 5 — Impacto e proteção do Neon Postgres", () => {
    it("24-27. Requisições bloqueadas em /api/comments, /api/comments/updates e /api/progress anon miss NÃO chamam getSql()", async () => {
      let sqlCalls = 0;
      const countingGetSql = async () => {
        sqlCalls += 1;
        return {} as Sql;
      };

      const stepUpGate = async () => ({
        status: "step_up" as const,
        code: "CHALLENGE_REQUIRED" as const,
        httpStatus: 403 as const,
        trustStatus: "untrusted" as const,
        shouldRenewTrust: false,
        redisAvailable: true,
      });

      const commentsBlocked = await handleGetComments(
        new Request("https://hikaritv.cc.cd/api/comments?animeId=21&episodeId=ep-1"),
        {
          getSql: countingGetSql,
          evaluateGate: stepUpGate,
        },
      );
      assert.equal(commentsBlocked.status, 403);
      assert.equal(sqlCalls, 0);

      const updatesBlocked = await handleGetCommentUpdates(
        new Request(
          "https://hikaritv.cc.cd/api/comments/updates?animeId=21&episodeId=ep-1&since=2026-01-01T00:00:00.000Z",
        ),
        {
          getSql: countingGetSql,
          evaluateGate: stepUpGate,
        },
      );
      assert.equal(updatesBlocked.status, 403);
      assert.equal(sqlCalls, 0);

      const progressBlocked = await handleProgressGetRequest(
        new Request(
          "https://hikaritv.cc.cd/api/progress?episodeId=ep-1&sessionId=anon-sess-1",
        ),
        {
          getSql: countingGetSql,
          resolveProgressUserKey: async () => "anon:anon-sess-1",
          getProgressEntryFromRedis: async () => null,
          evaluateGate: stepUpGate,
        },
      );
      assert.equal(progressBlocked.status, 403);
      assert.equal(sqlCalls, 0);

      // Se houve hit no Redis em /api/progress, não dispara miss gate mesmo se evaluateGate bloquearia misses
      const progressRedisHit = await handleProgressGetRequest(
        new Request(
          "https://hikaritv.cc.cd/api/progress?episodeId=ep-1&sessionId=anon-sess-1",
        ),
        {
          getSql: async () => {
            throw new Error("Postgres offline");
          },
          resolveProgressUserKey: async () => "anon:anon-sess-1",
          getProgressEntryFromRedis: async () => ({
            position: 42,
            duration: 1400,
            updated_at: new Date().toISOString(),
          }),
          evaluateGate: stepUpGate,
        },
      );
      assert.equal(progressRedisHit.status, 200);
      const progJson = (await progressRedisHit.json()) as { position: number };
      assert.equal(progJson.position, 42);
    });
  });

  describe("Grupo 6 — Auth, Search Miss e Player", () => {
    it("28-31. Login/cadastro/reset via /api/auth emitem trust no sucesso, bloqueiam brute-force e preservam Google OAuth", async () => {
      const redis = new FakeSecurityRedis();
      const loginSuccessRes = await handleAuthPostRequest(
        new Request("https://hikaritv.cc.cd/api/auth/sign-in/email", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "User-Agent": BROWSER_UA,
            "x-vercel-forwarded-for": "198.51.100.120",
          },
          body: JSON.stringify({ email: "user@hikaritv.cc.cd" }),
        }),
        {
          secretOverride: TEST_TRUST_SECRET,
          redisOverride: redis,
          handler: async () => Response.json({ user: { id: "u1" } }, { status: 200 }),
        },
      );
      assert.equal(loginSuccessRes.status, 200);
      const issuedCookie = loginSuccessRes.headers.get("set-cookie") ?? "";
      assert.match(issuedCookie, /^__Host-hikari_trust=/);

      const rawToken = extractCookieValue(issuedCookie, TRUST_COOKIE_NAME);
      assert.ok(rawToken);
      const verified = verifyTrustToken(rawToken, {
        userAgent: BROWSER_UA,
        secretOverride: TEST_TRUST_SECRET,
      });
      assert.equal(verified.status, "valid");

      // Google OAuth passa direto sem interferência
      let oauthForwarded = false;
      const oauthRes = await handleAuthPostRequest(
        new Request("https://hikaritv.cc.cd/api/auth/sign-in/social", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ provider: "google" }),
        }),
        {
          secretOverride: TEST_TRUST_SECRET,
          redisOverride: redis,
          handler: async () => {
            oauthForwarded = true;
            return Response.json({ url: "https://accounts.google.com" }, { status: 200 });
          },
        },
      );
      assert.equal(oauthForwarded, true);
      assert.equal(oauthRes.status, 200);
    });

    it("32. executeSearchCatalog aciona search_catalog_miss no miss de cache e propaga CHALLENGE_REQUIRED", async () => {
      await assert.rejects(
        () =>
          executeSearchCatalog(
            { q: `unique-miss-${Date.now()}`, page: 1 },
            {
              redisOverride: null,
              requestOverride: new Request("https://hikaritv.cc.cd/search"),
              evaluateGateOverride: async () => ({
                status: "step_up",
                code: "CHALLENGE_REQUIRED",
                httpStatus: 403,
                message: "Conclua a verificação.",
                trustStatus: "untrusted",
                shouldRenewTrust: false,
                redisAvailable: true,
              }),
              queryFn: async () => {
                throw new Error("queryFn não deve executar quando bloqueado pelo gate!");
              },
            },
          ),
        /CHALLENGE_REQUIRED/,
      );
    });

    it("33-34. Media proxy não pede CAPTCHA e utilitários client reconhecem códigos de desafio", async () => {
      const redis = new FakeSecurityRedis();
      const mediaGate = await evaluateAdaptiveGate({
        request: new Request("https://hikaritv.cc.cd/api/hls?u=https://maximaimg.online/a.m3u8", {
          headers: { "x-vercel-forwarded-for": "198.51.100.180" },
        }),
        scope: "media_proxy",
        redisOverride: redis,
        secretOverride: TEST_TRUST_SECRET,
      });
      assert.equal(mediaGate.status, "allow");
      assert.equal(ADAPTIVE_GATE_POLICIES.media_proxy.untrustedStepUpAt, null);

      assert.equal(isAdaptiveChallengeCode("CHALLENGE_REQUIRED"), true);
      assert.equal(isAdaptiveChallengeCode("STEP_UP_REQUIRED"), true);
      assert.equal(isAdaptiveChallengeCode("RATE_LIMITED"), false);

      const parsed = extractAdaptiveChallengeFromError(
        new Error("CHALLENGE_REQUIRED: Confirme para continuar."),
      );
      assert.deepEqual(parsed, {
        code: "CHALLENGE_REQUIRED",
        message: "Confirme para continuar.",
      });
    });
  });

  describe("Grupo 7 — Proteção global de visitantes por 7 dias, SEO e Fluxo Root", () => {
    it("35. Primeira visita sem cookie exige gate; após Turnstile válido libera por 7 dias sem login", async () => {
      const t0 = 1_760_000_000;
      const firstVisitRes = await handleTrustStatusGet(
        new Request("https://hikaritv.cc.cd/api/trust/status", {
          headers: {
            "User-Agent": BROWSER_UA,
            "x-vercel-forwarded-for": "198.51.100.200",
          },
        }),
        {
          nowSec: t0,
          secretOverride: TEST_TRUST_SECRET,
          isProductionOverride: true,
          turnstileSecretConfiguredOverride: true,
          turnstileSiteKeyConfiguredOverride: true,
        },
      );

      assert.equal(firstVisitRes.status, 200);
      assert.match(
        (firstVisitRes.headers.get("cache-control") ?? "").toLowerCase(),
        /private.*no-store/,
      );
      const firstBody = (await firstVisitRes.json()) as {
        gateRequired: boolean;
        trusted: boolean;
        status: string;
      };
      assert.equal(firstBody.gateRequired, true);
      assert.equal(firstBody.trusted, false);
      assert.equal(firstBody.status, "missing");

      const redis = new FakeSecurityRedis();
      const verifyRes = await handleTrustVerifyPost(
        new Request("https://hikaritv.cc.cd/api/trust/verify", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://hikaritv.cc.cd",
            "Sec-Fetch-Site": "same-origin",
            "User-Agent": BROWSER_UA,
            "x-vercel-forwarded-for": "198.51.100.200",
          },
          body: JSON.stringify({ token: "valid-visitor-token", action: "trust_challenge" }),
        }),
        {
          secretOverride: TEST_TRUST_SECRET,
          evaluateGateFn: (input) =>
            evaluateAdaptiveGate({ ...input, redisOverride: redis }),
          verifyTurnstileFn: async () => ({
            ok: true,
            code: "OK",
            action: "trust_challenge",
            hostname: "hikaritv.cc.cd",
          }),
        },
      );
      assert.equal(verifyRes.status, 200);
      const verifyJson = (await verifyRes.json()) as {
        ok: boolean;
        trustIssued: boolean;
        expiresInSec?: number;
      };
      assert.equal(verifyJson.ok, true);
      assert.equal(verifyJson.trustIssued, true);
      assert.equal(verifyJson.expiresInSec, 7 * 24 * 60 * 60);

      const setCookie = verifyRes.headers.get("set-cookie") ?? "";
      const tokenVal = extractCookieValue(setCookie.split(";")[0], TRUST_COOKIE_NAME);
      assert.ok(tokenVal);

      // Retorno durante os 7 dias (dia 5) sem login: liberado sem desafio
      const nowAfter5Days = Math.floor(Date.now() / 1000) + 5 * 24 * 60 * 60;
      const returnStatus = await evaluateVisitorTrustStatus(
        new Request("https://hikaritv.cc.cd/api/trust/status", {
          headers: {
            Cookie: `${TRUST_COOKIE_NAME}=${encodeURIComponent(tokenVal)}`,
            "User-Agent": BROWSER_UA,
          },
        }),
        {
          nowSec: nowAfter5Days,
          secretOverride: TEST_TRUST_SECRET,
          isProductionOverride: true,
          turnstileSecretConfiguredOverride: true,
          turnstileSiteKeyConfiguredOverride: true,
        },
      );
      assert.equal(returnStatus.gateRequired, false);
      assert.equal(returnStatus.trusted, true);
      assert.equal(returnStatus.status, "trusted");

      // Cookies apagados: volta a exigir verificação
      const clearedCookieStatus = await evaluateVisitorTrustStatus(
        new Request("https://hikaritv.cc.cd/api/trust/status", {
          headers: { "User-Agent": BROWSER_UA },
        }),
        {
          nowSec: nowAfter5Days,
          secretOverride: TEST_TRUST_SECRET,
          isProductionOverride: true,
          turnstileSecretConfiguredOverride: true,
          turnstileSiteKeyConfiguredOverride: true,
        },
      );
      assert.equal(clearedCookieStatus.gateRequired, true);
      assert.equal(clearedCookieStatus.status, "missing");

      // Outro navegador (sem cookie ou com motor incompatível): exige verificação
      const otherBrowserStatus = await evaluateVisitorTrustStatus(
        new Request("https://hikaritv.cc.cd/api/trust/status", {
          headers: {
            Cookie: `${TRUST_COOKIE_NAME}=${encodeURIComponent(tokenVal)}`,
            "User-Agent":
              "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:132.0) Gecko/20100101 Firefox/132.0",
          },
        }),
        {
          nowSec: nowAfter5Days,
          secretOverride: TEST_TRUST_SECRET,
          isProductionOverride: true,
          turnstileSecretConfiguredOverride: true,
          turnstileSiteKeyConfiguredOverride: true,
        },
      );
      assert.equal(otherBrowserStatus.gateRequired, true);
      assert.equal(otherBrowserStatus.status, "ua_mismatch");
    });

    it("36. Rejeita cookie adulterado ou expirado após 7 dias e preserva rotação de chaves", async () => {
      const t0 = 1_760_000_000;
      const oldKeyring: TrustCookieKeyring = {
        activeKid: "k0",
        keys: { k0: TEST_OLD_SECRET },
      };
      const rotatedKeyring: TrustCookieKeyring = {
        activeKid: "k1",
        keys: { k1: TEST_TRUST_SECRET, k0: TEST_OLD_SECRET },
      };

      const oldIssued = issueTrustToken({
        userAgent: BROWSER_UA,
        nowSec: t0,
        keyringOverride: oldKeyring,
      });
      assert.ok(oldIssued);

      // Com chave rotacionada dentro de 7 dias: ainda aceito
      const rotatedValid = await evaluateVisitorTrustStatus(
        new Request("https://hikaritv.cc.cd/api/trust/status", {
          headers: {
            Cookie: `${TRUST_COOKIE_NAME}=${encodeURIComponent(oldIssued.token)}`,
            "User-Agent": BROWSER_UA,
          },
        }),
        {
          nowSec: t0 + 3 * 24 * 60 * 60,
          keyringOverride: rotatedKeyring,
          isProductionOverride: true,
          turnstileSecretConfiguredOverride: true,
          turnstileSiteKeyConfiguredOverride: true,
        },
      );
      assert.equal(rotatedValid.gateRequired, false);
      assert.equal(rotatedValid.status, "trusted");

      // Após exatos 7 dias: expirado e gateRequired=true
      const after7Days = await evaluateVisitorTrustStatus(
        new Request("https://hikaritv.cc.cd/api/trust/status", {
          headers: {
            Cookie: `${TRUST_COOKIE_NAME}=${encodeURIComponent(oldIssued.token)}`,
            "User-Agent": BROWSER_UA,
          },
        }),
        {
          nowSec: t0 + 7 * 24 * 60 * 60 + 1,
          keyringOverride: rotatedKeyring,
          isProductionOverride: true,
          turnstileSecretConfiguredOverride: true,
          turnstileSiteKeyConfiguredOverride: true,
        },
      );
      assert.equal(after7Days.gateRequired, true);
      assert.equal(after7Days.trusted, false);
      assert.equal(after7Days.status, "expired");

      // Cookie adulterado: status="tampered" e gateRequired=true
      const parts = oldIssued.token.split(".");
      const tampered = `${parts[0]}.${parts[1]}.tampered_sig_value`;
      const tamperedRes = await evaluateVisitorTrustStatus(
        new Request("https://hikaritv.cc.cd/api/trust/status", {
          headers: {
            Cookie: `${TRUST_COOKIE_NAME}=${encodeURIComponent(tampered)}`,
            "User-Agent": BROWSER_UA,
          },
        }),
        {
          nowSec: t0 + 60,
          keyringOverride: rotatedKeyring,
          isProductionOverride: true,
          turnstileSecretConfiguredOverride: true,
          turnstileSiteKeyConfiguredOverride: true,
        },
      );
      assert.equal(tamperedRes.gateRequired, true);
      assert.equal(tamperedRes.status, "tampered");
    });

    it("37. Libera Googlebot e Bingbot verificados via FCrDNS e bloqueia User-Agent falsificado", async () => {
      const googleIp = "66.249.66.1";
      const googleReq = new Request("https://hikaritv.cc.cd/api/trust/status", {
        headers: {
          "User-Agent":
            "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
          "x-vercel-forwarded-for": googleIp,
        },
      });

      const verifiedGoogle = await evaluateVisitorTrustStatus(googleReq, {
        secretOverride: TEST_TRUST_SECRET,
        isProductionOverride: true,
        turnstileSecretConfiguredOverride: true,
        turnstileSiteKeyConfiguredOverride: true,
        dnsDeps: {
          reverse: async (ip) =>
            ip === googleIp ? ["crawl-66-249-66-1.googlebot.com"] : [],
          lookup: async (host) =>
            host === "crawl-66-249-66-1.googlebot.com"
              ? [{ address: googleIp }]
              : [],
        },
      });
      assert.equal(verifiedGoogle.gateRequired, false);
      assert.equal(verifiedGoogle.crawlerVerified, true);
      assert.equal(verifiedGoogle.crawler, "googlebot");
      assert.equal(verifiedGoogle.status, "crawler_verified");

      const bingIp = "157.55.39.10";
      const bingReq = new Request("https://hikaritv.cc.cd/api/trust/status", {
        headers: {
          "User-Agent":
            "Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)",
          "x-vercel-forwarded-for": bingIp,
        },
      });
      const verifiedBing = await evaluateVisitorTrustStatus(bingReq, {
        secretOverride: TEST_TRUST_SECRET,
        isProductionOverride: true,
        turnstileSecretConfiguredOverride: true,
        turnstileSiteKeyConfiguredOverride: true,
        dnsDeps: {
          reverse: async (ip) =>
            ip === bingIp ? ["msnbot-157-55-39-10.search.msn.com"] : [],
          lookup: async (host) =>
            host === "msnbot-157-55-39-10.search.msn.com"
              ? [{ address: bingIp }]
              : [],
        },
      });
      assert.equal(verifiedBing.gateRequired, false);
      assert.equal(verifiedBing.crawlerVerified, true);
      assert.equal(verifiedBing.crawler, "bingbot");

      // Spoofing: UA de Googlebot vindo de IP residencial/VPS que não confirma DNS direto/reverso
      const spoofedReq = new Request("https://hikaritv.cc.cd/api/trust/status", {
        headers: {
          "User-Agent":
            "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
          "x-vercel-forwarded-for": "203.0.113.77",
        },
      });
      const spoofCheck = await verifySearchCrawlerRequest(spoofedReq, {
        reverse: async () => ["evil.example.com"],
        lookup: async () => [{ address: "203.0.113.77" }],
      });
      assert.equal(spoofCheck.verified, false);
      assert.equal(spoofCheck.reason, "reverse_dns_mismatch");

      const spoofStatus = await evaluateVisitorTrustStatus(spoofedReq, {
        secretOverride: TEST_TRUST_SECRET,
        isProductionOverride: true,
        turnstileSecretConfiguredOverride: true,
        turnstileSiteKeyConfiguredOverride: true,
        dnsDeps: {
          reverse: async () => ["crawl-66-249-66-1.googlebot.com"],
          lookup: async () => [{ address: "66.249.66.1" }], // IP não bate com 203.0.113.77!
        },
      });
      assert.equal(spoofStatus.gateRequired, true);
      assert.equal(spoofStatus.crawlerVerified, false);
      assert.equal(spoofStatus.status, "missing");
    });

    it("38. Preserva renderização SSR com Open Graph e protege ambiente sem chaves sem travar dev", async () => {
      // Simula crawler Open Graph (WhatsApp / Discord / Twitterbot) batendo no SSR de anime/home:
      // middleware mantém Cache-Control público, sem Set-Cookie e sem redirecionar para CAPTCHA
      const htmlWithOg =
        '<!doctype html><html><head><meta property="og:title" content="Hikari" /></head><body><main>Catálogo</main></body></html>';
      const finalSsr = (await cacheControlMiddleware(
        {
          url: new URL("https://hikaritv.cc.cd/anime/123"),
          req: {
            method: "GET",
            headers: new Headers({
              Accept: "text/html",
              "User-Agent": "WhatsApp/2.23.20 A",
            }),
          },
        },
        async () =>
          new Response(htmlWithOg, {
            status: 200,
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              [HIKARI_SSR_ANON_ROOT_HEADER]: "1",
              [HIKARI_SSR_ANON_ANIME_HEADER]: "1",
            },
          }),
      )) as Response;
      assert.equal(finalSsr.status, 200);
      assert.equal(finalSsr.headers.get("set-cookie"), null);
      assert.match(finalSsr.headers.get("cache-control") ?? "", /s-maxage=/);
      assert.equal((finalSsr.headers.get("vary") ?? "").toLowerCase().includes("cookie"), false);

      // Em dev local sem chaves Turnstile/secret configuradas: gate não trava preview
      const devUnconfigured = await evaluateVisitorTrustStatus(
        new Request("http://localhost:3000/api/trust/status"),
        {
          secretOverride: "",
          isProductionOverride: false,
          turnstileSecretConfiguredOverride: false,
          turnstileSiteKeyConfiguredOverride: false,
        },
      );
      assert.equal(devUnconfigured.gateRequired, false);
      assert.equal(devUnconfigured.status, "unconfigured");

      // Em produção sem chaves: fail-closed ("misconfigured"), mas crawlers DNS verificados seguem indexando
      const prodMisconfigured = await evaluateVisitorTrustStatus(
        new Request("https://hikaritv.cc.cd/api/trust/status", {
          headers: { "User-Agent": BROWSER_UA },
        }),
        {
          secretOverride: "",
          isProductionOverride: true,
          turnstileSecretConfiguredOverride: false,
          turnstileSiteKeyConfiguredOverride: false,
        },
      );
      assert.equal(prodMisconfigured.gateRequired, true);
      assert.equal(prodMisconfigured.status, "misconfigured");
    });

    it("39. Máquina de estados client não permite fechar gate bloqueante sem aprovação do servidor nem entra em loop", async () => {
      resetVisitorGateClientStateForTests();
      let fetchCalls = 0;
      const mockFetchGate: typeof fetch = async () => {
        fetchCalls += 1;
        return Response.json({
          gateRequired: true,
          trusted: false,
          crawlerVerified: false,
          status: "missing",
        });
      };

      const checkPromise = ensureVisitorTrustVerified({
        fetchFn: mockFetchGate,
        isBrowserOverride: true,
      });

      // Chamada concorrente compartilha o mesmo single-flight
      const secondPromise = ensureVisitorTrustVerified({
        fetchFn: mockFetchGate,
        isBrowserOverride: true,
      });

      await new Promise((resolve) => setTimeout(resolve, 15));
      assert.equal(fetchCalls, 1);

      const openState = getAdaptiveChallengeState();
      assert.equal(openState.open, true);
      assert.equal(openState.blocking, true);
      assert.equal(openState.code, "VISITOR_GATE_REQUIRED");

      // Tentativa de fechar sem aprovação (ex: Escape / clique fora) é ignorada
      settleAdaptiveTrustChallenge(false);
      assert.equal(getAdaptiveChallengeState().open, true);
      assert.equal(getVisitorTrustClientState().status, "required");

      // Aprovação após /api/trust/verify emitir cookie libera o estado imediatamente sem reload
      settleAdaptiveTrustChallenge(true, { expiresInSec: 7 * 24 * 60 * 60 });
      const [r1, r2] = await Promise.all([checkPromise, secondPromise]);
      assert.equal(r1, true);
      assert.equal(r2, true);
      assert.equal(getAdaptiveChallengeState().open, false);
      assert.equal(getVisitorTrustClientState().status, "trusted");

      // Durante os 7 dias não refaz fetch
      const nowTrusted = Math.floor(Date.now() / 1000);
      const cachedResult = await ensureVisitorTrustVerified({
        fetchFn: mockFetchGate,
        nowSec: nowTrusted + 60,
        isBrowserOverride: true,
      });
      assert.equal(cachedResult, true);
      assert.equal(fetchCalls, 1);
      assert.equal(
        recheckVisitorTrustIfExpired({
          nowSec: nowTrusted + 60,
          fetchFn: mockFetchGate,
          isBrowserOverride: true,
        }),
        null,
      );

      // Após expirar os 7 dias, recheckVisitorTrustIfExpired revalida no servidor
      const expiredRecheck = recheckVisitorTrustIfExpired({
        nowSec: nowTrusted + 7 * 24 * 60 * 60 + 5,
        fetchFn: async () =>
          Response.json({
            gateRequired: true,
            trusted: false,
            crawlerVerified: false,
            status: "expired",
          }),
        isBrowserOverride: true,
      });
      assert.ok(expiredRecheck);
      await new Promise((resolve) => setTimeout(resolve, 15));
      assert.equal(getAdaptiveChallengeState().open, true);
      assert.equal(getAdaptiveChallengeState().blocking, true);
      settleAdaptiveTrustChallenge(true, { expiresInSec: 7 * 24 * 60 * 60 });
      assert.equal(await expiredRecheck, true);

      resetVisitorGateClientStateForTests();
    });
  });
});

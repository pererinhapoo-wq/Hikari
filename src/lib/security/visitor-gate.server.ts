import { isTurnstileProductionRuntime } from "@/lib/auth/turnstile.server";
import {
  verifySearchCrawlerRequest,
  type SearchCrawlerDnsDeps,
  type VerifiedCrawlerKind,
} from "./crawler-verify.server";
import {
  isTrustCookieConfigured,
  TRUST_COOKIE_MAX_LIFETIME_SEC,
  verifyTrustCookieFromRequest,
  type TrustCookieKeyring,
} from "./trust-cookie.server";

export type VisitorTrustStatusCode =
  | "trusted"
  | "crawler_verified"
  | "unconfigured"
  | "misconfigured"
  | "missing"
  | "expired"
  | "tampered"
  | "ua_mismatch";

export interface VisitorTrustStatusResponse {
  gateRequired: boolean;
  trusted: boolean;
  crawlerVerified: boolean;
  crawler?: VerifiedCrawlerKind;
  status: VisitorTrustStatusCode;
  expiresAtSec?: number;
}

export interface EvaluateVisitorTrustDeps {
  nowSec?: number;
  keyringOverride?: TrustCookieKeyring | null;
  secretOverride?: string;
  isProductionOverride?: boolean;
  turnstileSecretConfiguredOverride?: boolean;
  turnstileSiteKeyConfiguredOverride?: boolean;
  dnsDeps?: SearchCrawlerDnsDeps;
}

/**
 * Avalia no servidor se o visitante possui cookie `__Host-hikari_trust` válido
 * (assinatura HMAC-SHA256 + janela estrita de 7 dias) ou se é um crawler
 * de busca verificado por DNS reverso + direto.
 *
 * Zero consultas ao Neon Postgres e zero dependência obrigatória de Redis.
 */
export async function evaluateVisitorTrustStatus(
  request: Pick<Request, "headers">,
  deps?: EvaluateVisitorTrustDeps,
): Promise<VisitorTrustStatusResponse> {
  const nowSec = Math.floor(deps?.nowSec ?? Date.now() / 1000);

  const isProd =
    deps?.isProductionOverride ??
    isTurnstileProductionRuntime({
      vercelEnv: process.env.VERCEL_ENV?.trim(),
      isDeployed:
        Boolean(process.env.VERCEL?.trim()) ||
        Boolean(process.env.DATABASE_URL_CORE_2?.trim()),
      authDisabled: process.env.VITE_AUTH_ENABLED === "false",
      nodeEnv: process.env.NODE_ENV?.trim(),
    });

  const trustConfigured = isTrustCookieConfigured({
    keyringOverride: deps?.keyringOverride,
    secretOverride: deps?.secretOverride,
  });
  const turnstileSecretConfigured =
    deps?.turnstileSecretConfiguredOverride ??
    Boolean(process.env.TURNSTILE_SECRET_KEY?.trim());
  const turnstileSiteKeyConfigured =
    deps?.turnstileSiteKeyConfiguredOverride ??
    Boolean(process.env.VITE_TURNSTILE_SITE_KEY?.trim());

  const fullyConfigured =
    trustConfigured && turnstileSecretConfigured && turnstileSiteKeyConfigured;

  if (!fullyConfigured) {
    if (!isProd) {
      return {
        gateRequired: false,
        trusted: false,
        crawlerVerified: false,
        status: "unconfigured",
      };
    }

    const crawlerRes = await verifySearchCrawlerRequest(request, deps?.dnsDeps);
    if (crawlerRes.verified && crawlerRes.crawler) {
      return {
        gateRequired: false,
        trusted: true,
        crawlerVerified: true,
        crawler: crawlerRes.crawler,
        status: "crawler_verified",
      };
    }

    return {
      gateRequired: true,
      trusted: false,
      crawlerVerified: false,
      status: "misconfigured",
    };
  }

  const trustResult = verifyTrustCookieFromRequest(request, {
    keyringOverride: deps?.keyringOverride,
    secretOverride: deps?.secretOverride,
    nowSec,
  });

  if (trustResult.status === "valid") {
    if (trustResult.uaMismatch === "drastic") {
      const crawlerRes = await verifySearchCrawlerRequest(request, deps?.dnsDeps);
      if (crawlerRes.verified && crawlerRes.crawler) {
        return {
          gateRequired: false,
          trusted: true,
          crawlerVerified: true,
          crawler: crawlerRes.crawler,
          status: "crawler_verified",
        };
      }
      return {
        gateRequired: true,
        trusted: false,
        crawlerVerified: false,
        status: "ua_mismatch",
      };
    }

    const expiresAtSec = Math.min(
      trustResult.payload.exp,
      trustResult.payload.ciat + TRUST_COOKIE_MAX_LIFETIME_SEC,
    );

    return {
      gateRequired: false,
      trusted: true,
      crawlerVerified: false,
      status: "trusted",
      expiresAtSec,
    };
  }

  const crawlerRes = await verifySearchCrawlerRequest(request, deps?.dnsDeps);
  if (crawlerRes.verified && crawlerRes.crawler) {
    return {
      gateRequired: false,
      trusted: true,
      crawlerVerified: true,
      crawler: crawlerRes.crawler,
      status: "crawler_verified",
    };
  }

  const mappedStatus: VisitorTrustStatusCode =
    trustResult.status === "expired"
      ? "expired"
      : trustResult.status === "malformed" ||
          trustResult.status === "invalid_signature" ||
          trustResult.status === "unknown_kid"
        ? "tampered"
        : trustResult.status === "unconfigured"
          ? isProd
            ? "misconfigured"
            : "unconfigured"
          : "missing";

  return {
    gateRequired: mappedStatus !== "unconfigured",
    trusted: false,
    crawlerVerified: false,
    status: mappedStatus,
  };
}

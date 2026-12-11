import { createHash } from "node:crypto";
import {
  checkAndTrackAdaptiveSecurityGate,
  deleteSecurityRedisKey,
  revokeTrustJtiInRedis,
  buildTrustRevokedRedisKey,
  type RedisEvalClient,
} from "@/lib/redis";
import {
  verifyTrustCookieFromRequest,
  type TrustCookieKeyring,
  type TrustCookieVerificationResult,
} from "./trust-cookie.server";

export type AdaptiveGateScope =
  | "comments_read"
  | "comments_write"
  | "search_users"
  | "search_catalog_miss"
  | "progress_anon_miss"
  | "media_proxy"
  | "auth_attempt"
  | "fake_credentials"
  | "trust_verify"
  | "episode_report";

export type AdaptiveGateActionStatus = "allow" | "step_up" | "rate_limited";

export type AdaptiveChallengeCode =
  | "CHALLENGE_REQUIRED"
  | "STEP_UP_REQUIRED"
  | "RATE_LIMITED"
  | "TOO_MANY_REQUESTS";

export interface AdaptiveGatePolicy {
  windowSec: number;
  untrustedStepUpAt: number | null;
  untrustedHardLimitAt: number;
  trustedLimitAt: number;
  safetyIpLimitAt: number;
  failOpenOnRedisOutage: boolean;
}

export const ADAPTIVE_GATE_POLICIES: Record<
  AdaptiveGateScope,
  AdaptiveGatePolicy
> = {
  comments_read: {
    windowSec: 60,
    untrustedStepUpAt: 45,
    untrustedHardLimitAt: 90,
    trustedLimitAt: 140,
    safetyIpLimitAt: 360,
    failOpenOnRedisOutage: true,
  },
  comments_write: {
    windowSec: 60,
    untrustedStepUpAt: 12,
    untrustedHardLimitAt: 24,
    trustedLimitAt: 35,
    safetyIpLimitAt: 90,
    failOpenOnRedisOutage: false,
  },
  search_users: {
    windowSec: 60,
    untrustedStepUpAt: 20,
    untrustedHardLimitAt: 40,
    trustedLimitAt: 60,
    safetyIpLimitAt: 150,
    failOpenOnRedisOutage: true,
  },
  search_catalog_miss: {
    windowSec: 60,
    untrustedStepUpAt: 20,
    untrustedHardLimitAt: 40,
    trustedLimitAt: 50,
    safetyIpLimitAt: 140,
    failOpenOnRedisOutage: true,
  },
  progress_anon_miss: {
    windowSec: 60,
    untrustedStepUpAt: 30,
    untrustedHardLimitAt: 60,
    trustedLimitAt: 90,
    safetyIpLimitAt: 240,
    failOpenOnRedisOutage: true,
  },
  media_proxy: {
    windowSec: 60,
    untrustedStepUpAt: null, // Reprodução legítima não sofre pop-up de desafio; apenas proteção extrema 429
    untrustedHardLimitAt: 300,
    trustedLimitAt: 600,
    safetyIpLimitAt: 900,
    failOpenOnRedisOutage: true,
  },
  auth_attempt: {
    windowSec: 300,
    untrustedStepUpAt: null, // Better Auth captcha plugin já exige Turnstile em e-mail/senha/reset
    untrustedHardLimitAt: 25,
    trustedLimitAt: 30,
    safetyIpLimitAt: 50,
    failOpenOnRedisOutage: false,
  },
  fake_credentials: {
    windowSec: 60,
    untrustedStepUpAt: 20,
    untrustedHardLimitAt: 40,
    trustedLimitAt: 20,
    safetyIpLimitAt: 40,
    failOpenOnRedisOutage: true,
  },
  trust_verify: {
    windowSec: 60,
    untrustedStepUpAt: null,
    untrustedHardLimitAt: 15,
    trustedLimitAt: 15,
    safetyIpLimitAt: 30,
    failOpenOnRedisOutage: false,
  },
  episode_report: {
    windowSec: 60,
    untrustedStepUpAt: 8,
    untrustedHardLimitAt: 16,
    trustedLimitAt: 24,
    safetyIpLimitAt: 60,
    failOpenOnRedisOutage: false,
  },
};

export interface AdaptiveGateDecision {
  status: AdaptiveGateActionStatus;
  code?: AdaptiveChallengeCode;
  httpStatus?: 403 | 429;
  retryAfterSec?: number;
  message?: string;
  trustStatus:
    | "trusted"
    | "untrusted"
    | "revoked"
    | "tampered"
    | "expired"
    | "unconfigured"
    | "unavailable";
  jti?: string;
  shouldRenewTrust: boolean;
  redisAvailable: boolean;
}

export interface AdaptiveGateEvaluateInput {
  request: Pick<Request, "headers">;
  scope: AdaptiveGateScope;
  weight?: number;
  nowMs?: number;
  redisOverride?: RedisEvalClient | null;
  keyringOverride?: TrustCookieKeyring | null;
  secretOverride?: string;
  inMemoryFallbackStore?: Map<string, { count: number; expiresAtMs: number }>;
}

const MAX_IN_MEMORY_FALLBACK_ENTRIES = 5000;
const defaultInMemoryRlStore = new Map<
  string,
  { count: number; expiresAtMs: number }
>();

function incrementInMemoryBucket(
  store: Map<string, { count: number; expiresAtMs: number }>,
  key: string,
  windowSec: number,
  weight: number,
  nowMs: number,
): { count: number; ttlSec: number } {
  const existing = store.get(key);
  if (!existing || existing.expiresAtMs <= nowMs) {
    if (store.size >= MAX_IN_MEMORY_FALLBACK_ENTRIES) {
      // Remove entradas expiradas primeiro; se ainda cheio, limpa o mais antigo
      for (const [k, v] of store.entries()) {
        if (v.expiresAtMs <= nowMs) store.delete(k);
        if (store.size < MAX_IN_MEMORY_FALLBACK_ENTRIES) break;
      }
      if (store.size >= MAX_IN_MEMORY_FALLBACK_ENTRIES) {
        const firstKey = store.keys().next().value;
        if (firstKey !== undefined) store.delete(firstKey);
      }
    }
    const expiresAtMs = nowMs + windowSec * 1000;
    store.set(key, { count: weight, expiresAtMs });
    return { count: weight, ttlSec: windowSec };
  }

  existing.count += weight;
  const ttlSec = Math.max(1, Math.ceil((existing.expiresAtMs - nowMs) / 1000));
  return { count: existing.count, ttlSec };
}

function isLikelyIpAddress(raw: string): boolean {
  const val = raw.trim();
  if (!val || val.length > 64) return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(val)) return true;
  if (/^[0-9a-fA-F:]+$/.test(val) && val.includes(":")) return true;
  return false;
}

/**
 * Extrai IP confiável priorizando cabeçalhos injetados pela borda Vercel.
 * Nunca confia cegamente em X-Forwarded-For sem verificar formato e prioridade.
 */
export function extractTrustedClientIp(
  headers: Headers,
): string | null {
  const vercelForwarded = headers.get("x-vercel-forwarded-for");
  if (vercelForwarded) {
    const first = vercelForwarded.split(",")[0]?.trim();
    if (first && isLikelyIpAddress(first)) return first;
  }

  const realIp = headers.get("x-real-ip")?.trim();
  if (realIp && isLikelyIpAddress(realIp)) {
    return realIp;
  }

  // Fallback para desenvolvimento local ou proxies sem x-vercel-forwarded-for
  const xff = headers.get("x-forwarded-for");
  if (xff) {
    const first = xff.split(",")[0]?.trim();
    if (first && isLikelyIpAddress(first)) return first;
  }

  return null;
}

export function extractNetworkSubnet(ip: string | null): string | null {
  if (!ip) return null;
  if (ip.includes(".")) {
    const parts = ip.split(".");
    if (parts.length === 4) {
      return `${parts[0]}.${parts[1]}.${parts[2]}.0/24`;
    }
  }
  if (ip.includes(":")) {
    const parts = ip.split(":").filter(Boolean);
    if (parts.length >= 3) {
      return `${parts.slice(0, 3).join(":")}::/48`;
    }
  }
  return ip;
}

export function hashSecurityIdentifier(value: string): string {
  return createHash("sha256")
    .update(`hikari-sec-v1:${value}`, "utf8")
    .digest("hex")
    .slice(0, 20);
}

export function buildIpHash(headers: Headers): string {
  const ip = extractTrustedClientIp(headers);
  if (!ip) return "unknown-ip";
  return hashSecurityIdentifier(`ip:${ip}`);
}

function mapTrustVerificationStatus(
  res: TrustCookieVerificationResult,
): AdaptiveGateDecision["trustStatus"] {
  switch (res.status) {
    case "valid":
      return "trusted";
    case "expired":
      return "expired";
    case "invalid_signature":
    case "malformed":
    case "unknown_kid":
      return "tampered";
    case "unconfigured":
      return "unconfigured";
    case "missing":
    default:
      return "untrusted";
  }
}

export async function evaluateAdaptiveGate(
  input: AdaptiveGateEvaluateInput,
): Promise<AdaptiveGateDecision> {
  const policy = ADAPTIVE_GATE_POLICIES[input.scope];
  const nowMs = input.nowMs ?? Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const weight = Math.max(0, Math.floor(input.weight ?? 1));
  const bucket = Math.floor(nowSec / policy.windowSec);

  const trustResult = verifyTrustCookieFromRequest(input.request, {
    keyringOverride: input.keyringOverride,
    secretOverride: input.secretOverride,
    nowSec,
  });

  const ipHash = buildIpHash(input.request.headers);
  const ipBucketKey = `sec:rl:ip:${ipHash}:${input.scope}:${bucket}`;
  const isTrustValid = trustResult.status === "valid";
  const jti = isTrustValid ? trustResult.payload.jti : undefined;
  const trustBucketKey = jti
    ? `sec:rl:trust:${jti}:${input.scope}:${bucket}`
    : null;
  const revokedKey = jti ? buildTrustRevokedRedisKey(jti) : null;

  // Inconsistência drástica de User-Agent (ex.: browser -> script/curl) exige nova verificação
  if (isTrustValid && trustResult.uaMismatch === "drastic") {
    const remainingTtl = Math.max(60, trustResult.payload.exp - nowSec);
    void revokeTrustJtiInRedis(trustResult.payload.jti, remainingTtl, {
      redisOverride: input.redisOverride,
    });
    return {
      status: "step_up",
      code: "STEP_UP_REQUIRED",
      httpStatus: 403,
      message:
        "Detectamos uma mudança suspeita na sessão do navegador. Conclua a verificação de segurança para continuar.",
      trustStatus: "revoked",
      jti,
      shouldRenewTrust: false,
      redisAvailable: true,
    };
  }

  const redisResult = await checkAndTrackAdaptiveSecurityGate({
    revokedKey,
    primaryKey: trustBucketKey ?? ipBucketKey,
    secondaryKey: trustBucketKey ? ipBucketKey : null,
    windowSec: policy.windowSec,
    weight,
    redisOverride: input.redisOverride,
  });

  if (!redisResult.available) {
    // Redis indisponível:
    // - Não concede relaxamento extra de confiança.
    // - Catálogo/navegação pública permanecem fail-open, protegidos por limite conservador em memória por instância.
    const memStore = input.inMemoryFallbackStore ?? defaultInMemoryRlStore;
    const mem = incrementInMemoryBucket(
      memStore,
      `mem:${ipHash}:${input.scope}:${bucket}`,
      policy.windowSec,
      weight,
      nowMs,
    );

    if (
      !policy.failOpenOnRedisOutage &&
      mem.count > policy.untrustedHardLimitAt
    ) {
      return {
        status: "rate_limited",
        code: input.scope === "auth_attempt" ? "TOO_MANY_REQUESTS" : "RATE_LIMITED",
        httpStatus: 429,
        retryAfterSec: mem.ttlSec,
        message: "Muitas requisições em sequência. Aguarde alguns instantes.",
        trustStatus: "unavailable",
        jti,
        shouldRenewTrust: false,
        redisAvailable: false,
      };
    }

    // Mesmo em rotas fail-open, bloqueia apenas flood extremo na instância local (> 2x limite)
    if (mem.count > policy.untrustedHardLimitAt * 2) {
      return {
        status: "rate_limited",
        code: "RATE_LIMITED",
        httpStatus: 429,
        retryAfterSec: mem.ttlSec,
        message: "Limite temporário de requisições atingido. Tente novamente em instantes.",
        trustStatus: "unavailable",
        jti,
        shouldRenewTrust: false,
        redisAvailable: false,
      };
    }

    return {
      status: "allow",
      trustStatus: isTrustValid ? "unavailable" : mapTrustVerificationStatus(trustResult),
      jti,
      shouldRenewTrust: false,
      redisAvailable: false,
    };
  }

  // Caso com cookie válido: verificar revogação e limites isolados por jti + teto agregado de segurança por IP
  if (isTrustValid && jti) {
    if (redisResult.revoked) {
      return {
        status: "step_up",
        code: "STEP_UP_REQUIRED",
        httpStatus: 403,
        message:
          "Sua verificação de segurança precisa ser renovada. Conclua o desafio para continuar.",
        trustStatus: "revoked",
        jti,
        shouldRenewTrust: false,
        redisAvailable: true,
      };
    }

    const effectiveTrustedLimit =
      trustResult.uaMismatch === "minor"
        ? Math.max(10, Math.floor(policy.trustedLimitAt * 0.6))
        : policy.trustedLimitAt;

    if (redisResult.primaryCount > effectiveTrustedLimit) {
      // Abuso excessivo ou cookie compartilhado por automação -> revoga jti e exige novo desafio
      if (redisResult.primaryCount > Math.ceil(effectiveTrustedLimit * 1.25)) {
        const remainingTtl = Math.max(60, trustResult.payload.exp - nowSec);
        void revokeTrustJtiInRedis(jti, remainingTtl, {
          redisOverride: input.redisOverride,
        });
      }

      if (policy.untrustedStepUpAt !== null) {
        return {
          status: "step_up",
          code: "STEP_UP_REQUIRED",
          httpStatus: 403,
          retryAfterSec: redisResult.primaryTtlSec || policy.windowSec,
          message:
            "Atividade incomum detectada. Confirme a verificação de segurança para continuar.",
          trustStatus: "revoked",
          jti,
          shouldRenewTrust: false,
          redisAvailable: true,
        };
      }

      return {
        status: "rate_limited",
        code: input.scope === "auth_attempt" ? "TOO_MANY_REQUESTS" : "RATE_LIMITED",
        httpStatus: 429,
        retryAfterSec: redisResult.primaryTtlSec || policy.windowSec,
        message: "Muitas requisições em sequência. Aguarde alguns instantes.",
        trustStatus: "trusted",
        jti,
        shouldRenewTrust: false,
        redisAvailable: true,
      };
    }

    if (redisResult.secondaryCount > policy.safetyIpLimitAt) {
      return {
        status: "rate_limited",
        code: input.scope === "auth_attempt" ? "TOO_MANY_REQUESTS" : "RATE_LIMITED",
        httpStatus: 429,
        retryAfterSec: redisResult.secondaryTtlSec || policy.windowSec,
        message: "Limite de tráfego atingido neste endereço. Aguarde alguns instantes.",
        trustStatus: "trusted",
        jti,
        shouldRenewTrust: false,
        redisAvailable: true,
      };
    }

    return {
      status: "allow",
      trustStatus: "trusted",
      jti,
      shouldRenewTrust: trustResult.shouldRenew,
      redisAvailable: true,
    };
  }

  // Caso sem cookie válido (1ª visita, expirado ou adulterado)
  const mappedStatus = mapTrustVerificationStatus(trustResult);
  const isTampered = mappedStatus === "tampered";
  const count = redisResult.primaryCount;
  const ttl = redisResult.primaryTtlSec || policy.windowSec;

  const effectiveHardLimit = isTampered
    ? Math.max(5, Math.floor(policy.untrustedHardLimitAt * 0.5))
    : policy.untrustedHardLimitAt;

  if (count > effectiveHardLimit) {
    return {
      status: "rate_limited",
      code: input.scope === "auth_attempt" ? "TOO_MANY_REQUESTS" : "RATE_LIMITED",
      httpStatus: 429,
      retryAfterSec: ttl,
      message: "Muitas requisições em sequência. Aguarde alguns instantes.",
      trustStatus: mappedStatus,
      shouldRenewTrust: false,
      redisAvailable: true,
    };
  }

  if (policy.untrustedStepUpAt !== null) {
    const effectiveStepUp = isTampered
      ? Math.max(3, Math.floor(policy.untrustedStepUpAt * 0.3))
      : policy.untrustedStepUpAt;

    if (count > effectiveStepUp) {
      return {
        status: "step_up",
        code: isTampered ? "STEP_UP_REQUIRED" : "CHALLENGE_REQUIRED",
        httpStatus: 403,
        retryAfterSec: ttl,
        message:
          "Para proteger o Hikari contra automação, conclua uma rápida verificação de segurança.",
        trustStatus: mappedStatus,
        shouldRenewTrust: false,
        redisAvailable: true,
      };
    }
  }

  return {
    status: "allow",
    trustStatus: mappedStatus,
    shouldRenewTrust: false,
    redisAvailable: true,
  };
}

export function buildAdaptiveGateErrorResponse(
  decision: AdaptiveGateDecision,
): Response {
  const status = decision.httpStatus ?? (decision.status === "rate_limited" ? 429 : 403);
  const headers: Record<string, string> = {
    "Cache-Control": "private, no-cache, no-store, must-revalidate",
    "CDN-Cache-Control": "private, no-store",
  };
  if (decision.retryAfterSec && decision.retryAfterSec > 0) {
    headers["Retry-After"] = String(Math.ceil(decision.retryAfterSec));
  }
  return Response.json(
    {
      ok: false,
      code: decision.code ?? (status === 429 ? "RATE_LIMITED" : "CHALLENGE_REQUIRED"),
      error:
        decision.message ??
        (status === 429
          ? "Muitas requisições em sequência. Aguarde alguns instantes."
          : "Verificação de segurança necessária para continuar."),
      ...(decision.retryAfterSec ? { retryAfterSec: decision.retryAfterSec } : {}),
    },
    { status, headers },
  );
}

/**
 * Controle dedicado contra força bruta por e-mail normalizado em login/reset.
 */
const AUTH_FAILURE_WINDOW_SEC = 15 * 60; // 15 min
const AUTH_FAILURE_MAX_ATTEMPTS = 8;

export function buildAuthEmailFailureKey(email: string): string {
  const normalized = email.trim().toLowerCase();
  return `sec:auth:fail:${hashSecurityIdentifier(`email:${normalized}`)}`;
}

export async function isAuthEmailRateLimited(
  email: string | null | undefined,
  options?: { redisOverride?: RedisEvalClient | null },
): Promise<{ limited: boolean; retryAfterSec: number }> {
  const clean = email?.trim().toLowerCase();
  if (!clean) return { limited: false, retryAfterSec: 0 };
  const res = await checkAndTrackAdaptiveSecurityGate({
    primaryKey: buildAuthEmailFailureKey(clean),
    windowSec: AUTH_FAILURE_WINDOW_SEC,
    weight: 0, // apenas consulta
    redisOverride: options?.redisOverride,
  });
  if (!res.available) return { limited: false, retryAfterSec: 0 };
  if (res.primaryCount >= AUTH_FAILURE_MAX_ATTEMPTS) {
    return {
      limited: true,
      retryAfterSec: Math.max(60, res.primaryTtlSec || AUTH_FAILURE_WINDOW_SEC),
    };
  }
  return { limited: false, retryAfterSec: 0 };
}

export async function recordAuthFailureSignal(params: {
  request: Pick<Request, "headers">;
  email?: string | null;
  redisOverride?: RedisEvalClient | null;
  keyringOverride?: TrustCookieKeyring | null;
  secretOverride?: string;
}): Promise<{ failureCount: number; jtiRevoked: boolean }> {
  const cleanEmail = params.email?.trim().toLowerCase();
  const emailKey = cleanEmail ? buildAuthEmailFailureKey(cleanEmail) : null;
  const ipHash = buildIpHash(params.request.headers);
  const ipFailKey = `sec:auth:ipfail:${ipHash}`;

  const res = await checkAndTrackAdaptiveSecurityGate({
    primaryKey: emailKey ?? ipFailKey,
    secondaryKey: emailKey ? ipFailKey : null,
    windowSec: AUTH_FAILURE_WINDOW_SEC,
    weight: 1,
    redisOverride: params.redisOverride,
  });

  let jtiRevoked = false;
  const trust = verifyTrustCookieFromRequest(params.request, {
    keyringOverride: params.keyringOverride,
    secretOverride: params.secretOverride,
  });

  // Se houver cookie de confiança e excesso de falhas de login, revoga o jti
  if (
    trust.status === "valid" &&
    res.available &&
    (res.primaryCount >= 5 || res.secondaryCount >= 8)
  ) {
    const remainingTtl = Math.max(60, trust.payload.exp - Math.floor(Date.now() / 1000));
    jtiRevoked = await revokeTrustJtiInRedis(trust.payload.jti, remainingTtl, {
      redisOverride: params.redisOverride,
    });
  }

  return {
    failureCount: res.primaryCount,
    jtiRevoked,
  };
}

export async function clearAuthFailureSignal(
  email: string | null | undefined,
  options?: { redisOverride?: RedisEvalClient | null },
): Promise<void> {
  const clean = email?.trim().toLowerCase();
  if (!clean) return;
  await deleteSecurityRedisKey(buildAuthEmailFailureKey(clean), {
    redisOverride: options?.redisOverride,
  });
}

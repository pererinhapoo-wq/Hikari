import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Cookie próprio de navegador confiável do Hikari Principal.
 * Prefixo `__Host-` garante Secure, Path=/ e ausência de Domain no navegador.
 */
export const TRUST_COOKIE_NAME = "__Host-hikari_trust";
export const TRUST_COOKIE_VERSION = 1 as const;
export const TRUST_COOKIE_DEFAULT_KEY_ID = "k1";
export const TRUST_COOKIE_INITIAL_TTL_SEC = 7 * 24 * 60 * 60; // 7 dias
export const TRUST_COOKIE_RENEWAL_MIN_AGE_SEC = 48 * 60 * 60; // só renova após 48h de emissão
export const TRUST_COOKIE_MAX_LIFETIME_SEC = 30 * 24 * 60 * 60; // teto absoluto de 30 dias sem novo Turnstile
export const TRUST_COOKIE_MIN_SECRET_LENGTH = 16;

const MAX_TRUST_COOKIE_TOKEN_CHARS = 1024;
const TOKEN_PART_REGEX = /^[A-Za-z0-9_-]+$/;

export interface TrustCookieKeyring {
  activeKid: string;
  keys: Record<string, string>;
}

export interface TrustCookiePayload {
  v: 1;
  kid: string;
  jti: string;
  iat: number;
  exp: number;
  ciat: number;
  lvl: 1;
  uah?: string;
}

export type TrustCookieVerificationResult =
  | {
      status: "valid";
      payload: TrustCookiePayload;
      rawToken: string;
      shouldRenew: boolean;
      uaMismatch: "none" | "minor" | "drastic";
    }
  | {
      status:
        | "missing"
        | "unconfigured"
        | "malformed"
        | "unknown_kid"
        | "invalid_signature"
        | "expired";
      payload?: TrustCookiePayload;
      rawToken?: string;
    };

export interface TrustCookieOptions {
  keyringOverride?: TrustCookieKeyring | null;
  secretOverride?: string;
  nowSec?: number;
}

function readEnv(key: string): string | undefined {
  const raw =
    typeof process !== "undefined" && process.env ? process.env[key] : undefined;
  const trimmed = raw?.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * Resolve o conjunto de chaves exclusivo para o cookie de confiança.
 * Nunca reutiliza BETTER_AUTH_SECRET e nunca usa fallback hardcoded.
 */
export function resolveTrustCookieKeyring(
  options?: Pick<TrustCookieOptions, "keyringOverride" | "secretOverride">,
): TrustCookieKeyring | null {
  if (options?.keyringOverride !== undefined) {
    if (!options.keyringOverride) return null;
    const activeSecret =
      options.keyringOverride.keys[options.keyringOverride.activeKid];
    if (
      !activeSecret ||
      activeSecret.length < TRUST_COOKIE_MIN_SECRET_LENGTH
    ) {
      return null;
    }
    return options.keyringOverride;
  }

  const primarySecret =
    options?.secretOverride !== undefined
      ? options.secretOverride.trim()
      : readEnv("HIKARI_TRUST_COOKIE_SECRET");

  if (!primarySecret || primarySecret.length < TRUST_COOKIE_MIN_SECRET_LENGTH) {
    return null;
  }

  const activeKid =
    readEnv("HIKARI_TRUST_COOKIE_KEY_ID") || TRUST_COOKIE_DEFAULT_KEY_ID;
  const keys: Record<string, string> = {
    [activeKid]: primarySecret,
  };

  // Suporte opcional a rotação sem downtime via HIKARI_TRUST_COOKIE_PREVIOUS_SECRETS
  // Formato aceito: "k0:segredo_anterior,k-1:outro_segredo" ou JSON {"k0":"..."}
  const previousRaw = readEnv("HIKARI_TRUST_COOKIE_PREVIOUS_SECRETS");
  if (previousRaw) {
    if (previousRaw.startsWith("{")) {
      try {
        const parsed = JSON.parse(previousRaw) as Record<string, unknown>;
        for (const [kid, sec] of Object.entries(parsed)) {
          const cleanKid = kid.trim();
          const cleanSec = typeof sec === "string" ? sec.trim() : "";
          if (
            cleanKid &&
            cleanKid !== activeKid &&
            cleanSec.length >= TRUST_COOKIE_MIN_SECRET_LENGTH
          ) {
            keys[cleanKid] = cleanSec;
          }
        }
      } catch {
        // Ignora formato inválido sem quebrar a chave primária
      }
    } else {
      for (const entry of previousRaw.split(",")) {
        const idx = entry.indexOf(":");
        if (idx <= 0) continue;
        const cleanKid = entry.slice(0, idx).trim();
        const cleanSec = entry.slice(idx + 1).trim();
        if (
          cleanKid &&
          cleanKid !== activeKid &&
          cleanSec.length >= TRUST_COOKIE_MIN_SECRET_LENGTH
        ) {
          keys[cleanKid] = cleanSec;
        }
      }
    }
  }

  return { activeKid, keys };
}

export function isTrustCookieConfigured(
  options?: Pick<TrustCookieOptions, "keyringOverride" | "secretOverride">,
): boolean {
  return resolveTrustCookieKeyring(options) !== null;
}

/**
 * Classificação grosseira de família de User-Agent para sinal auxiliar de risco.
 * Nunca armazena o User-Agent bruto nem bloqueia atualizações normais de navegador.
 */
export function classifyCoarseUserAgentFamily(userAgent?: string | null): {
  category: "browser" | "script" | "unknown";
  bucket: string;
} {
  const ua = (userAgent ?? "").trim().toLowerCase();
  if (!ua) {
    return { category: "unknown", bucket: "empty" };
  }

  if (
    /\b(curl|wget|python-requests|python-urllib|httpx|aiohttp|axios|node-fetch|undici|go-http-client|java\/|okhttp|ruby|perl|php|libwww|scrapy|bot|spider|crawler|headlesschrome|puppeteer|playwright)\b/.test(
      ua,
    )
  ) {
    return { category: "script", bucket: "automation" };
  }

  const isMobile =
    /\b(mobile|android|iphone|ipad|ipod)\b/.test(ua) ? "mobile" : "desktop";

  if (ua.includes("firefox/") || ua.includes("gecko/")) {
    return { category: "browser", bucket: `gecko:${isMobile}` };
  }
  if (
    ua.includes("safari/") &&
    !ua.includes("chrome/") &&
    !ua.includes("chromium/") &&
    !ua.includes("crios/") &&
    !ua.includes("edg/")
  ) {
    return { category: "browser", bucket: `webkit:${isMobile}` };
  }
  if (
    ua.includes("chrome/") ||
    ua.includes("chromium/") ||
    ua.includes("crios/") ||
    ua.includes("edg/") ||
    ua.includes("opr/") ||
    ua.includes("mozilla/5.0")
  ) {
    return { category: "browser", bucket: `blink:${isMobile}` };
  }

  return { category: "unknown", bucket: `other:${isMobile}` };
}

export function computeCoarseUaTag(userAgent?: string | null): string {
  const { category, bucket } = classifyCoarseUserAgentFamily(userAgent);
  return `${category}:${bucket}`;
}

export function evaluateUaConsistency(
  tokenUah: string | undefined,
  currentUserAgent?: string | null,
): "none" | "minor" | "drastic" {
  if (!tokenUah) return "none";
  const current = classifyCoarseUserAgentFamily(currentUserAgent);
  const currentTag = `${current.category}:${current.bucket}`;
  if (tokenUah === currentTag) return "none";

  // Emissão veio de navegador e requisição atual usa cliente de automação/script ou UA vazio
  if (
    tokenUah.startsWith("browser:") &&
    (current.category === "script" || current.category === "unknown")
  ) {
    return "drastic";
  }

  // Mudança drástica entre motores totalmente distintos (ex: webkit:mobile -> gecko:desktop)
  const [tokenCat, tokenEngine] = tokenUah.split(":");
  const currentEngine = current.bucket.split(":")[0];
  if (tokenCat === "browser" && tokenEngine && currentEngine && tokenEngine !== currentEngine) {
    return "drastic";
  }

  // Apenas variação desktop/mobile no mesmo motor
  return "minor";
}

function signTokenBody(signingInput: string, secret: string): Buffer {
  return createHmac("sha256", secret).update(signingInput, "utf8").digest();
}

export function issueTrustToken(params?: {
  userAgent?: string | null;
  challengeIssuedAtSec?: number;
  ttlSec?: number;
  nowSec?: number;
  jti?: string;
  keyringOverride?: TrustCookieKeyring | null;
  secretOverride?: string;
}): { token: string; payload: TrustCookiePayload; maxAgeSec: number } | null {
  const keyring = resolveTrustCookieKeyring(params);
  if (!keyring) {
    return null;
  }

  const secret = keyring.keys[keyring.activeKid];
  if (!secret) {
    return null;
  }

  const nowSec = Math.floor(params?.nowSec ?? Date.now() / 1000);
  const ciat = Math.floor(params?.challengeIssuedAtSec ?? nowSec);
  const ttlSec = Math.max(
    60,
    Math.floor(params?.ttlSec ?? TRUST_COOKIE_INITIAL_TTL_SEC),
  );
  const maxAllowedExp = ciat + TRUST_COOKIE_MAX_LIFETIME_SEC;
  const exp = Math.min(nowSec + ttlSec, maxAllowedExp);
  const effectiveMaxAge = exp - nowSec;
  if (effectiveMaxAge <= 0) {
    return null;
  }

  const jti = params?.jti?.trim() || randomBytes(16).toString("base64url");
  const payload: TrustCookiePayload = {
    v: TRUST_COOKIE_VERSION,
    kid: keyring.activeKid,
    jti,
    iat: nowSec,
    exp,
    ciat,
    lvl: 1,
    ...(params?.userAgent !== undefined
      ? { uah: computeCoarseUaTag(params.userAgent) }
      : {}),
  };

  const encodedPayload = Buffer.from(JSON.stringify(payload), "utf8").toString(
    "base64url",
  );
  const signingInput = `v${TRUST_COOKIE_VERSION}.${encodedPayload}`;
  const signature = signTokenBody(signingInput, secret).toString("base64url");

  return {
    token: `${signingInput}.${signature}`,
    payload,
    maxAgeSec: effectiveMaxAge,
  };
}

export function extractCookieValue(
  cookieHeader: string | null | undefined,
  cookieName: string,
): string | null {
  if (!cookieHeader || cookieHeader.trim().length === 0) {
    return null;
  }
  const targetLower = cookieName.toLowerCase();
  const pairs = cookieHeader.split(";");
  for (const pair of pairs) {
    const trimmed = pair.trim();
    if (!trimmed) continue;
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex <= 0) continue;
    const name = trimmed.slice(0, eqIndex).trim().toLowerCase();
    if (name !== targetLower) continue;
    const rawValue = trimmed.slice(eqIndex + 1).trim();
    if (!rawValue) return null;
    try {
      return decodeURIComponent(rawValue);
    } catch {
      return rawValue;
    }
  }
  return null;
}

export function verifyTrustToken(
  rawToken: string | null | undefined,
  options?: TrustCookieOptions & { userAgent?: string | null },
): TrustCookieVerificationResult {
  if (!rawToken || !rawToken.trim()) {
    return { status: "missing" };
  }

  const keyring = resolveTrustCookieKeyring(options);
  if (!keyring) {
    return { status: "unconfigured" };
  }

  const token = rawToken.trim();
  if (token.length > MAX_TRUST_COOKIE_TOKEN_CHARS) {
    return { status: "malformed", rawToken: token };
  }

  const parts = token.split(".");
  if (parts.length !== 3) {
    return { status: "malformed", rawToken: token };
  }

  const [versionPart, payloadPart, sigPart] = parts;
  if (
    versionPart !== `v${TRUST_COOKIE_VERSION}` ||
    !payloadPart ||
    !sigPart ||
    !TOKEN_PART_REGEX.test(payloadPart) ||
    !TOKEN_PART_REGEX.test(sigPart)
  ) {
    return { status: "malformed", rawToken: token };
  }

  let parsed: unknown;
  try {
    const jsonStr = Buffer.from(payloadPart, "base64url").toString("utf8");
    parsed = JSON.parse(jsonStr);
  } catch {
    return { status: "malformed", rawToken: token };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { status: "malformed", rawToken: token };
  }

  const obj = parsed as Record<string, unknown>;
  if (
    obj.v !== TRUST_COOKIE_VERSION ||
    obj.lvl !== 1 ||
    typeof obj.kid !== "string" ||
    !obj.kid.trim() ||
    typeof obj.jti !== "string" ||
    obj.jti.trim().length < 8 ||
    obj.jti.trim().length > 64 ||
    typeof obj.iat !== "number" ||
    !Number.isFinite(obj.iat) ||
    typeof obj.exp !== "number" ||
    !Number.isFinite(obj.exp) ||
    typeof obj.ciat !== "number" ||
    !Number.isFinite(obj.ciat)
  ) {
    return { status: "malformed", rawToken: token };
  }

  const payload: TrustCookiePayload = {
    v: 1,
    kid: obj.kid.trim(),
    jti: obj.jti.trim(),
    iat: Math.floor(obj.iat),
    exp: Math.floor(obj.exp),
    ciat: Math.floor(obj.ciat),
    lvl: 1,
    ...(typeof obj.uah === "string" && obj.uah.trim()
      ? { uah: obj.uah.trim() }
      : {}),
  };

  const secret = keyring.keys[payload.kid];
  if (!secret) {
    return { status: "unknown_kid", payload, rawToken: token };
  }

  const signingInput = `${versionPart}.${payloadPart}`;
  const expectedDigest = signTokenBody(signingInput, secret);
  let providedDigest: Buffer;
  try {
    providedDigest = Buffer.from(sigPart, "base64url");
  } catch {
    return { status: "malformed", rawToken: token };
  }

  if (providedDigest.length !== expectedDigest.length) {
    return { status: "invalid_signature", payload, rawToken: token };
  }

  if (!timingSafeEqual(providedDigest, expectedDigest)) {
    return { status: "invalid_signature", payload, rawToken: token };
  }

  const nowSec = Math.floor(options?.nowSec ?? Date.now() / 1000);
  if (nowSec >= payload.exp || payload.exp <= payload.iat) {
    return { status: "expired", payload, rawToken: token };
  }

  if (nowSec >= payload.ciat + TRUST_COOKIE_MAX_LIFETIME_SEC) {
    return { status: "expired", payload, rawToken: token };
  }

  const ageSec = nowSec - payload.iat;
  const remainingAbsoluteSec = payload.ciat + TRUST_COOKIE_MAX_LIFETIME_SEC - nowSec;
  const shouldRenew =
    ageSec >= TRUST_COOKIE_RENEWAL_MIN_AGE_SEC && remainingAbsoluteSec > 60;

  const uaMismatch = evaluateUaConsistency(
    payload.uah,
    options?.userAgent,
  );

  return {
    status: "valid",
    payload,
    rawToken: token,
    shouldRenew,
    uaMismatch,
  };
}

export function verifyTrustCookieFromRequest(
  request: Pick<Request, "headers">,
  options?: TrustCookieOptions,
): TrustCookieVerificationResult {
  const cookieHeader = request.headers.get("cookie");
  const rawToken = extractCookieValue(cookieHeader, TRUST_COOKIE_NAME);
  return verifyTrustToken(rawToken, {
    ...options,
    userAgent: request.headers.get("user-agent"),
  });
}

export function renewTrustToken(
  verified: Extract<TrustCookieVerificationResult, { status: "valid" }>,
  options?: TrustCookieOptions & { userAgent?: string | null },
): { token: string; payload: TrustCookiePayload; maxAgeSec: number } | null {
  const nowSec = Math.floor(options?.nowSec ?? Date.now() / 1000);
  const remainingAbs =
    verified.payload.ciat + TRUST_COOKIE_MAX_LIFETIME_SEC - nowSec;
  if (remainingAbs <= 60) {
    return null;
  }

  return issueTrustToken({
    ...options,
    nowSec,
    challengeIssuedAtSec: verified.payload.ciat,
    jti: verified.payload.jti,
    userAgent: options?.userAgent,
    ttlSec: Math.min(TRUST_COOKIE_INITIAL_TTL_SEC, remainingAbs),
  });
}

export function buildTrustSetCookieHeader(
  token: string,
  maxAgeSec: number,
  options?: { isProduction?: boolean },
): string {
  const clampedMaxAge = Math.max(0, Math.floor(maxAgeSec));
  // Prefixo __Host- exige Secure, Path=/ e ausência de Domain.
  // Browsers modernos aceitam Secure também em http://localhost; em ambientes
  // explícitos sem TLS fora de localhost, mantemos Secure conforme spec __Host-.
  const parts = [
    `${TRUST_COOKIE_NAME}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${clampedMaxAge}`,
  ];
  if (options?.isProduction !== false) {
    parts.push("Secure");
  } else {
    parts.push("Secure");
  }
  return parts.join("; ");
}

export function buildClearTrustCookieHeader(): string {
  return [
    `${TRUST_COOKIE_NAME}=`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=0",
    "Secure",
  ].join("; ");
}

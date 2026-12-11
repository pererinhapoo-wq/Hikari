import { lookup as dnsLookup, reverse as dnsReverse } from "node:dns/promises";
import { isIP } from "node:net";
import { extractTrustedClientIp } from "./adaptive-gate.server";

export type VerifiedCrawlerKind = "googlebot" | "bingbot";

export interface SearchCrawlerVerificationResult {
  verified: boolean;
  crawler: VerifiedCrawlerKind | null;
  reason:
    | "not_crawler_ua"
    | "missing_ip"
    | "private_ip"
    | "reverse_dns_mismatch"
    | "forward_dns_mismatch"
    | "dns_error"
    | "dns_verified";
}

export interface SearchCrawlerDnsDeps {
  reverse?: (ip: string) => Promise<string[]>;
  lookup?: (hostname: string) => Promise<Array<{ address: string }>>;
  nowMs?: number;
  bypassCache?: boolean;
}

const GOOGLE_CRAWLER_UA_REGEX =
  /\b(googlebot|google-inspectiontool|googleother|adsbot-google|mediapartners-google|apis-google|storebot-google)\b/i;
const BING_CRAWLER_UA_REGEX = /\b(bingbot|msnbot|adidxbot|bingpreview)\b/i;

const DNS_TIMEOUT_MS = 1500;
const POSITIVE_CACHE_TTL_MS = 60 * 60 * 1000; // 1 hora
const NEGATIVE_CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutos
const MAX_CACHE_ENTRIES = 1024;

const crawlerDnsCache = new Map<
  string,
  {
    verified: boolean;
    reason: SearchCrawlerVerificationResult["reason"];
    expiresAtMs: number;
  }
>();

export function identifyCandidateSearchCrawler(
  userAgent: string | null | undefined,
): VerifiedCrawlerKind | null {
  const ua = (userAgent ?? "").trim();
  if (!ua) return null;
  if (GOOGLE_CRAWLER_UA_REGEX.test(ua)) return "googlebot";
  if (BING_CRAWLER_UA_REGEX.test(ua)) return "bingbot";
  return null;
}

export function normalizeIpAddress(rawIp: string | null | undefined): string | null {
  const trimmed = (rawIp ?? "").trim();
  if (!trimmed) return null;
  const mappedV4Match = trimmed.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i);
  const candidate = mappedV4Match ? mappedV4Match[1] : trimmed;
  if (isIP(candidate) === 0) return null;
  return candidate.toLowerCase();
}

export function isPrivateOrReservedIp(ip: string): boolean {
  const normalized = ip.toLowerCase();
  if (normalized.includes(".")) {
    const parts = normalized.split(".").map((p) => Number(p));
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return true;
    }
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }

  if (
    normalized === "::" ||
    normalized === "::1" ||
    normalized.startsWith("fc") ||
    normalized.startsWith("fd") ||
    normalized.startsWith("fe80:")
  ) {
    return true;
  }

  return false;
}

export function isAllowedCrawlerHostname(
  crawler: VerifiedCrawlerKind,
  hostname: string,
): boolean {
  const clean = hostname.trim().toLowerCase().replace(/\.+$/, "");
  if (!clean) return false;
  if (crawler === "googlebot") {
    return clean.endsWith(".googlebot.com") || clean.endsWith(".google.com");
  }
  return clean.endsWith(".search.msn.com");
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("DNS timeout")), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function writeCache(
  key: string,
  verified: boolean,
  reason: SearchCrawlerVerificationResult["reason"],
  nowMs: number,
): void {
  if (crawlerDnsCache.size >= MAX_CACHE_ENTRIES) {
    for (const [k, v] of crawlerDnsCache.entries()) {
      if (v.expiresAtMs <= nowMs) crawlerDnsCache.delete(k);
      if (crawlerDnsCache.size < MAX_CACHE_ENTRIES) break;
    }
    if (crawlerDnsCache.size >= MAX_CACHE_ENTRIES) {
      const oldest = crawlerDnsCache.keys().next().value;
      if (oldest !== undefined) crawlerDnsCache.delete(oldest);
    }
  }
  crawlerDnsCache.set(key, {
    verified,
    reason,
    expiresAtMs: nowMs + (verified ? POSITIVE_CACHE_TTL_MS : NEGATIVE_CACHE_TTL_MS),
  });
}

/**
 * Verificação documentada FCrDNS (Forward-Confirmed Reverse DNS) para Googlebot e Bingbot:
 * 1. Nunca confia apenas no User-Agent.
 * 2. Executa reverse DNS (PTR) no IP de origem confiável e exige domínio oficial
 *    (`.googlebot.com`, `.google.com` ou `.search.msn.com`).
 * 3. Executa forward DNS (A/AAAA) no hostname retornado e confirma que resolve
 *    exatamente para o mesmo IP da requisição.
 */
export async function verifySearchCrawlerRequest(
  request: Pick<Request, "headers">,
  deps?: SearchCrawlerDnsDeps,
): Promise<SearchCrawlerVerificationResult> {
  const crawler = identifyCandidateSearchCrawler(
    request.headers.get("user-agent"),
  );
  if (!crawler) {
    return { verified: false, crawler: null, reason: "not_crawler_ua" };
  }

  const rawIp = extractTrustedClientIp(request.headers);
  const ip = normalizeIpAddress(rawIp);
  if (!ip) {
    return { verified: false, crawler, reason: "missing_ip" };
  }

  const usingCustomDns = Boolean(deps?.reverse || deps?.lookup);
  if (!usingCustomDns && isPrivateOrReservedIp(ip)) {
    return { verified: false, crawler, reason: "private_ip" };
  }

  const nowMs = deps?.nowMs ?? Date.now();
  const cacheKey = `${crawler}:${ip}`;
  if (!usingCustomDns && !deps?.bypassCache) {
    const cached = crawlerDnsCache.get(cacheKey);
    if (cached && cached.expiresAtMs > nowMs) {
      return {
        verified: cached.verified,
        crawler,
        reason: cached.reason,
      };
    }
  }

  const reverseFn = deps?.reverse ?? dnsReverse;
  const lookupFn =
    deps?.lookup ??
    ((hostname: string) => dnsLookup(hostname, { all: true, verbatim: true }));

  try {
    const hostnames = await withTimeout(reverseFn(ip), DNS_TIMEOUT_MS);
    const matchingHost = hostnames.find((host) =>
      isAllowedCrawlerHostname(crawler, host),
    );
    if (!matchingHost) {
      if (!usingCustomDns) {
        writeCache(cacheKey, false, "reverse_dns_mismatch", nowMs);
      }
      return {
        verified: false,
        crawler,
        reason: "reverse_dns_mismatch",
      };
    }

    const cleanHost = matchingHost.trim().replace(/\.+$/, "");
    const resolved = await withTimeout(lookupFn(cleanHost), DNS_TIMEOUT_MS);
    const matchesOriginalIp = resolved.some(
      (entry) => normalizeIpAddress(entry?.address) === ip,
    );

    if (!matchesOriginalIp) {
      if (!usingCustomDns) {
        writeCache(cacheKey, false, "forward_dns_mismatch", nowMs);
      }
      return {
        verified: false,
        crawler,
        reason: "forward_dns_mismatch",
      };
    }

    if (!usingCustomDns) {
      writeCache(cacheKey, true, "dns_verified", nowMs);
    }
    return {
      verified: true,
      crawler,
      reason: "dns_verified",
    };
  } catch {
    if (!usingCustomDns) {
      writeCache(cacheKey, false, "dns_error", nowMs);
    }
    return {
      verified: false,
      crawler,
      reason: "dns_error",
    };
  }
}

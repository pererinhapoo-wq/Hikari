import {
  getRequest,
  getResponseHeader,
  removeResponseHeader,
  setResponseHeader,
} from "@tanstack/react-start/server";
import {
  HIKARI_SSR_ANON_ANIME_HEADER,
  HIKARI_SSR_ANON_ROOT_HEADER,
  HIKARI_SSR_PRIVATE_HEADER,
  PRIVATE_NO_STORE_CACHE_CONTROL,
  hasNonPublicCacheDirective,
  hasPotentialAuthCredentials,
} from "./ssr-cache-policy";

export function getCurrentRequestSafe(): Request | null {
  try {
    return getRequest() ?? null;
  } catch {
    return null;
  }
}

export function currentRequestHasPotentialCredentials(): boolean {
  const req = getCurrentRequestSafe();
  if (!req) return false;
  return hasPotentialAuthCredentials(req.headers);
}

function responseAlreadyMarkedPrivate(): boolean {
  if (getResponseHeader(HIKARI_SSR_PRIVATE_HEADER) === "1") {
    return true;
  }
  const setCookie = getResponseHeader("set-cookie");
  if (
    (typeof setCookie === "string" && setCookie.trim().length > 0) ||
    (Array.isArray(setCookie) && setCookie.length > 0)
  ) {
    return true;
  }
  const cacheControl = getResponseHeader("cache-control");
  if (
    typeof cacheControl === "string" &&
    hasNonPublicCacheDirective(cacheControl)
  ) {
    return true;
  }
  const cdnCacheControl = getResponseHeader("cdn-cache-control");
  if (
    typeof cdnCacheControl === "string" &&
    hasNonPublicCacheDirective(cdnCacheControl)
  ) {
    return true;
  }
  return false;
}

/**
 * Marca a resposta HTTP SSR/ServerFn atual como estritamente privada e não cacheável.
 * Seguro para chamar fora de contexto HTTP (ex.: testes unitários isolados).
 */
export function markCurrentSsrResponsePrivate(): void {
  try {
    setResponseHeader("Cache-Control", PRIVATE_NO_STORE_CACHE_CONTROL);
    setResponseHeader("CDN-Cache-Control", PRIVATE_NO_STORE_CACHE_CONTROL);
    setResponseHeader("Pragma", "no-cache");
    setResponseHeader(HIKARI_SSR_PRIVATE_HEADER, "1");
    removeResponseHeader(HIKARI_SSR_ANON_ROOT_HEADER);
    removeResponseHeader(HIKARI_SSR_ANON_ANIME_HEADER);
  } catch {
    // Fora de um ciclo HTTP do TanStack Start (ex.: chamada unitária direta)
  }
}

export function markCurrentSsrRootAnonymous(): void {
  try {
    if (responseAlreadyMarkedPrivate()) {
      markCurrentSsrResponsePrivate();
      return;
    }
    if (currentRequestHasPotentialCredentials()) {
      markCurrentSsrResponsePrivate();
      return;
    }
    setResponseHeader(HIKARI_SSR_ANON_ROOT_HEADER, "1");
  } catch {
    // Ignora fora do contexto HTTP
  }
}

export function markCurrentSsrAnimeAnonymous(): void {
  try {
    if (responseAlreadyMarkedPrivate()) {
      markCurrentSsrResponsePrivate();
      return;
    }
    if (currentRequestHasPotentialCredentials()) {
      markCurrentSsrResponsePrivate();
      return;
    }
    setResponseHeader(HIKARI_SSR_ANON_ANIME_HEADER, "1");
  } catch {
    // Ignora fora do contexto HTTP
  }
}

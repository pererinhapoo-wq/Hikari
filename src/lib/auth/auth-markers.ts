export const SIGNED_OUT_COOKIE_NAME = "hikari_signed_out";
export const SIGNED_OUT_STORAGE_KEY = "hikari_signed_out";
export const PREVIEW_ADMIN_EMAIL_STORAGE_KEY = "hikari_preview_admin_email";
export const AUTH_SYNC_STORAGE_KEY = "hikari_auth_sync";
export const AUTH_STATE_CHANGED_EVENT = "hikari:auth-state-changed";

const authMarkerListeners = new Set<() => void>();

export function hasSignedOutCookieInHeader(
  cookieHeader: string | null | undefined,
): boolean {
  if (!cookieHeader) return false;
  const pairs = cookieHeader.split(";");
  for (const pair of pairs) {
    const trimmed = pair.trim();
    if (!trimmed) continue;
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex <= 0) continue;
    const name = trimmed.slice(0, eqIndex).trim();
    if (name !== SIGNED_OUT_COOKIE_NAME) continue;
    const value = trimmed.slice(eqIndex + 1).trim().toLowerCase();
    if (value === "1" || value === "true") {
      return true;
    }
  }
  return false;
}

export function hasSignedOutCookieInDocument(): boolean {
  if (typeof document === "undefined" || typeof document.cookie !== "string") {
    return false;
  }
  return hasSignedOutCookieInHeader(document.cookie);
}

export function hasSignedOutClientMarker(): boolean {
  if (typeof window === "undefined") return false;
  try {
    if (window.sessionStorage?.getItem(SIGNED_OUT_STORAGE_KEY) === "true") {
      return true;
    }
  } catch {
    // ignore storage errors
  }
  return hasSignedOutCookieInDocument();
}

export function notifyAuthMarkerChange(): void {
  for (const listener of authMarkerListeners) {
    try {
      listener();
    } catch {
      // ignore listener error
    }
  }
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    try {
      window.dispatchEvent(new Event(AUTH_STATE_CHANGED_EVENT));
    } catch {
      // ignore event dispatch errors in minimal test shims
    }
  }
}

export function getSignedOutSetCookieHeader(
  signedOut: boolean,
  isHttps: boolean,
): string {
  const secureAttr = isHttps ? "; Secure" : "";
  if (signedOut) {
    return `${SIGNED_OUT_COOKIE_NAME}=1; Path=/; SameSite=Lax${secureAttr}`;
  }
  return `${SIGNED_OUT_COOKIE_NAME}=; Path=/; Max-Age=0; SameSite=Lax${secureAttr}`;
}

export function markSignedOutClientMarker(): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage?.setItem(SIGNED_OUT_STORAGE_KEY, "true");
    window.sessionStorage?.removeItem(PREVIEW_ADMIN_EMAIL_STORAGE_KEY);
  } catch {
    // ignore
  }
  try {
    if (typeof document !== "undefined" && typeof document.cookie === "string") {
      const isHttps = window.location?.protocol === "https:";
      document.cookie = getSignedOutSetCookieHeader(true, isHttps);
      if (isHttps) {
        // Garante remoção/sobrescrita caso um cookie anterior sem atributo Secure exista
        document.cookie = `${SIGNED_OUT_COOKIE_NAME}=1; Path=/; SameSite=Lax`;
      }
    }
  } catch {
    // ignore
  }
  try {
    window.localStorage?.setItem(AUTH_SYNC_STORAGE_KEY, `out:${Date.now()}`);
  } catch {
    // ignore
  }
  notifyAuthMarkerChange();
}

export function clearSignedOutClientMarker(): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage?.removeItem(SIGNED_OUT_STORAGE_KEY);
  } catch {
    // ignore
  }
  try {
    if (typeof document !== "undefined" && typeof document.cookie === "string") {
      document.cookie = getSignedOutSetCookieHeader(false, false);
      if (window.location?.protocol === "https:") {
        document.cookie = getSignedOutSetCookieHeader(false, true);
      }
    }
  } catch {
    // ignore
  }
  try {
    window.localStorage?.setItem(AUTH_SYNC_STORAGE_KEY, `in:${Date.now()}`);
  } catch {
    // ignore
  }
  notifyAuthMarkerChange();
}

export function subscribeAuthMarkerChange(listener: () => void): () => void {
  authMarkerListeners.add(listener);

  if (typeof window === "undefined" || typeof window.addEventListener !== "function") {
    return () => {
      authMarkerListeners.delete(listener);
    };
  }

  const onAuthEvent = () => {
    listener();
  };

  const onStorage = (event: StorageEvent) => {
    if (
      event.key === SIGNED_OUT_STORAGE_KEY ||
      event.key === AUTH_SYNC_STORAGE_KEY ||
      event.key === "grok-auth.bearer-token" ||
      event.key === null
    ) {
      listener();
    }
  };

  window.addEventListener(AUTH_STATE_CHANGED_EVENT, onAuthEvent);
  window.addEventListener("storage", onStorage);

  return () => {
    authMarkerListeners.delete(listener);
    window.removeEventListener(AUTH_STATE_CHANGED_EVENT, onAuthEvent);
    window.removeEventListener("storage", onStorage);
  };
}

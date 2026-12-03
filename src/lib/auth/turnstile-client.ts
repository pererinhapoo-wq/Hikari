export type TurnstileWidgetStatus =
  | "loading"
  | "ready"
  | "verified"
  | "expired"
  | "error";

/**
 * Lê apenas a Site Key pública do Cloudflare Turnstile (`VITE_TURNSTILE_SITE_KEY`).
 * Nunca acessa ou importa `TURNSTILE_SECRET_KEY`.
 */
export function getTurnstileSiteKey(): string | undefined {
  const raw =
    typeof import.meta !== "undefined" && import.meta.env
      ? import.meta.env.VITE_TURNSTILE_SITE_KEY
      : typeof process !== "undefined" && process.env
        ? process.env.VITE_TURNSTILE_SITE_KEY
        : undefined;
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  return trimmed || undefined;
}

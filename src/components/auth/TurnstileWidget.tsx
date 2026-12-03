import { useCallback, useEffect, useId, useRef, useState } from "react";
import { AlertCircle, RefreshCw, ShieldCheck } from "lucide-react";
import {
  getTurnstileSiteKey,
  type TurnstileWidgetStatus,
} from "@/lib/auth/turnstile-client";
import { cn } from "@/lib/utils";

const TURNSTILE_SCRIPT_URL =
  "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
const TURNSTILE_SCRIPT_ATTR = "data-hikari-turnstile";
const TURNSTILE_LOAD_TIMEOUT_MS = 12_000;

interface TurnstileRenderOptions {
  sitekey: string;
  theme?: "light" | "dark" | "auto";
  language?: string;
  size?: "normal" | "compact" | "flexible";
  appearance?: "always" | "execute" | "interaction-only";
  action?: string;
  callback?: (token: string) => void;
  "expired-callback"?: () => void;
  "error-callback"?: (errorCode?: string) => void;
  "timeout-callback"?: () => void;
}

interface TurnstileApi {
  render: (
    container: string | HTMLElement,
    options: TurnstileRenderOptions,
  ) => string;
  reset: (widgetId?: string) => void;
  remove: (widgetId?: string) => void;
}

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

let turnstileScriptPromise: Promise<TurnstileApi> | null = null;

function loadTurnstileScript(): Promise<TurnstileApi> {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return Promise.reject(new Error("Turnstile requer ambiente de navegador."));
  }

  if (window.turnstile) {
    return Promise.resolve(window.turnstile);
  }

  if (turnstileScriptPromise) {
    return turnstileScriptPromise;
  }

  turnstileScriptPromise = new Promise<TurnstileApi>((resolve, reject) => {
    let settled = false;
    let timeoutId: number | null = null;

    const existing = document.querySelector<HTMLScriptElement>(
      `script[${TURNSTILE_SCRIPT_ATTR}="true"]`,
    );

    const cleanup = (scriptEl?: HTMLScriptElement | null, removeEl = false) => {
      if (timeoutId !== null) {
        window.clearTimeout(timeoutId);
        timeoutId = null;
      }
      if (scriptEl) {
        scriptEl.removeEventListener("load", handleLoad);
        scriptEl.removeEventListener("error", handleError);
        if (removeEl && scriptEl.parentNode) {
          scriptEl.parentNode.removeChild(scriptEl);
        }
      }
    };

    const fail = (err: Error, scriptEl?: HTMLScriptElement | null) => {
      if (settled) return;
      settled = true;
      turnstileScriptPromise = null;
      cleanup(scriptEl, true);
      reject(err);
    };

    const handleLoad = () => {
      if (settled) return;
      if (window.turnstile) {
        settled = true;
        cleanup(scriptEl);
        resolve(window.turnstile);
      } else {
        fail(new Error("API do Cloudflare Turnstile indisponível."), scriptEl);
      }
    };

    const handleError = () => {
      fail(
        new Error("Falha ao carregar o script do Cloudflare Turnstile."),
        scriptEl,
      );
    };

    const scriptEl = existing ?? document.createElement("script");
    if (!existing) {
      scriptEl.src = TURNSTILE_SCRIPT_URL;
      scriptEl.async = true;
      scriptEl.defer = true;
      scriptEl.setAttribute(TURNSTILE_SCRIPT_ATTR, "true");
    }

    scriptEl.addEventListener("load", handleLoad);
    scriptEl.addEventListener("error", handleError);

    timeoutId = window.setTimeout(() => {
      fail(
        new Error("Tempo esgotado ao carregar a verificação de segurança."),
        scriptEl,
      );
    }, TURNSTILE_LOAD_TIMEOUT_MS);

    if (!existing) {
      document.head.appendChild(scriptEl);
    } else if (window.turnstile) {
      handleLoad();
    }
  });

  return turnstileScriptPromise;
}

interface TurnstileWidgetProps {
  siteKey?: string;
  action?: "login" | "register" | "forgot" | "trust_challenge";
  resetKey?: number;
  disabled?: boolean;
  externalError?: string | null;
  onTokenChange: (token: string | null) => void;
  onStatusChange?: (status: TurnstileWidgetStatus) => void;
}

export function TurnstileWidget({
  siteKey,
  action = "login",
  resetKey = 0,
  disabled = false,
  externalError = null,
  onTokenChange,
  onStatusChange,
}: TurnstileWidgetProps) {
  const resolvedSiteKey = siteKey?.trim() || getTurnstileSiteKey();
  const statusId = useId();
  const containerRef = useRef<HTMLDivElement>(null);
  const widgetIdRef = useRef<string | null>(null);

  const onTokenChangeRef = useRef(onTokenChange);
  const onStatusChangeRef = useRef(onStatusChange);

  useEffect(() => {
    onTokenChangeRef.current = onTokenChange;
    onStatusChangeRef.current = onStatusChange;
  }, [onTokenChange, onStatusChange]);

  const [status, setStatus] = useState<TurnstileWidgetStatus>("loading");
  const [internalMessage, setInternalMessage] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  const updateStatus = useCallback((next: TurnstileWidgetStatus) => {
    setStatus(next);
    onStatusChangeRef.current?.(next);
  }, []);

  useEffect(() => {
    if (!resolvedSiteKey) {
      return;
    }

    let cancelled = false;

    void loadTurnstileScript()
      .then((api) => {
        if (cancelled || !containerRef.current) return;

        if (widgetIdRef.current !== null) {
          try {
            api.remove(widgetIdRef.current);
          } catch {
            /* ignore stale widget */
          }
          widgetIdRef.current = null;
        }

        const containerWidth = containerRef.current.clientWidth;
        const isVeryNarrowScreen =
          containerWidth > 0
            ? containerWidth < 300
            : typeof window !== "undefined" && window.innerWidth < 385;

        let settledDuringRender = false;

        widgetIdRef.current = api.render(containerRef.current, {
          sitekey: resolvedSiteKey,
          theme: "dark",
          language: "pt-br",
          size: isVeryNarrowScreen ? "compact" : "flexible",
          appearance: "always",
          action,
          callback: (token) => {
            if (cancelled) return;
            settledDuringRender = true;
            setInternalMessage(null);
            updateStatus("verified");
            onTokenChangeRef.current(token);
          },
          "expired-callback": () => {
            if (cancelled) return;
            settledDuringRender = true;
            onTokenChangeRef.current(null);
            updateStatus("expired");
            setInternalMessage(
              "A verificação expirou. Conclua o desafio novamente para continuar.",
            );
          },
          "timeout-callback": () => {
            if (cancelled) return;
            settledDuringRender = true;
            onTokenChangeRef.current(null);
            updateStatus("expired");
            setInternalMessage(
              "O tempo da verificação expirou. Tente novamente.",
            );
          },
          "error-callback": () => {
            if (cancelled) return;
            settledDuringRender = true;
            onTokenChangeRef.current(null);
            updateStatus("error");
            setInternalMessage(
              "Não foi possível validar o desafio de segurança. Tente novamente.",
            );
          },
        });

        if (!cancelled && !settledDuringRender) {
          updateStatus("ready");
        }
      })
      .catch(() => {
        if (cancelled) return;
        onTokenChangeRef.current(null);
        updateStatus("error");
        setInternalMessage(
          "Não foi possível carregar a verificação de segurança do Cloudflare.",
        );
      });

    return () => {
      cancelled = true;
      if (widgetIdRef.current !== null && window.turnstile) {
        try {
          window.turnstile.remove(widgetIdRef.current);
        } catch {
          /* ignore */
        }
        widgetIdRef.current = null;
      }
    };
  }, [resolvedSiteKey, action, reloadNonce, updateStatus]);

  useEffect(() => {
    if (resetKey === 0) return;
    let cancelled = false;
    onTokenChangeRef.current(null);

    Promise.resolve().then(() => {
      if (cancelled) return;
      if (widgetIdRef.current !== null && window.turnstile) {
        try {
          window.turnstile.reset(widgetIdRef.current);
          setInternalMessage(null);
          updateStatus("ready");
        } catch {
          setInternalMessage(null);
          updateStatus("loading");
          setReloadNonce((prev) => prev + 1);
        }
      }
    });

    return () => {
      cancelled = true;
    };
  }, [resetKey, updateStatus]);

  if (!resolvedSiteKey) {
    return null;
  }

  const handleRetry = () => {
    setInternalMessage(null);
    onTokenChangeRef.current(null);
    if (widgetIdRef.current !== null && window.turnstile) {
      try {
        window.turnstile.reset(widgetIdRef.current);
        updateStatus("ready");
        return;
      } catch {
        /* fallback to reload */
      }
    }
    updateStatus("loading");
    setReloadNonce((prev) => prev + 1);
  };

  const displayedError = externalError || internalMessage;

  return (
    <div
      className="space-y-1.5"
      aria-describedby={displayedError ? statusId : undefined}
    >
      <div
        className={cn(
          "relative flex min-h-[65px] w-full items-center justify-center overflow-hidden rounded-xl border bg-[#08070d]/85 px-1 py-1 transition-colors",
          displayedError
            ? "border-rose-500/45"
            : status === "verified"
              ? "border-emerald-500/35"
              : "border-white/10",
          disabled && "pointer-events-none opacity-65",
        )}
      >
        {status === "loading" && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center gap-2 bg-[#08070d]/90 px-3 py-2 text-xs text-zinc-400">
            <ShieldCheck className="size-4 shrink-0 animate-pulse text-[#c084fc]" />
            <span>Carregando verificação de segurança...</span>
          </div>
        )}

        <div
          ref={containerRef}
          data-testid="hikari-turnstile-container"
          className="flex min-h-[65px] w-full items-center justify-center"
        />
      </div>

      {displayedError && (
        <div
          id={statusId}
          role="alert"
          aria-live="polite"
          className="flex items-center justify-between gap-2 text-xs text-rose-300"
        >
          <span className="inline-flex items-start gap-1.5 leading-relaxed">
            <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
            <span>{displayedError}</span>
          </span>

          {(status === "error" || status === "expired") && (
            <button
              type="button"
              onClick={handleRetry}
              disabled={disabled}
              className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-white/10 bg-white/[0.04] px-2 py-1 text-[11px] font-medium text-zinc-200 transition-colors hover:border-[#c084fc]/50 hover:bg-white/[0.08] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#c084fc] disabled:opacity-50"
            >
              <RefreshCw className="size-3" />
              <span>Recarregar</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}

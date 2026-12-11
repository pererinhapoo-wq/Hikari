import { useCallback, useEffect, useRef, useState } from "react";
import { AlertCircle, Loader2, RefreshCw, ShieldCheck, X } from "lucide-react";
import { TurnstileWidget } from "@/components/auth/TurnstileWidget";
import { Logo } from "@/components/logo";
import { useScrollLock } from "@/lib/scroll-lock";
import {
  ensureVisitorTrustVerified,
  getAdaptiveChallengeState,
  settleAdaptiveTrustChallenge,
  subscribeAdaptiveChallenge,
  type AdaptiveChallengeState,
} from "@/lib/security/adaptive-challenge-client";
import { cn } from "@/lib/utils";

export function AdaptiveChallengeModal() {
  const [challengeState, setChallengeState] = useState<AdaptiveChallengeState>(
    () => getAdaptiveChallengeState(),
  );
  const [submitting, setSubmitting] = useState(false);
  const [retryingGateCheck, setRetryingGateCheck] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [resetKey, setResetKey] = useState(0);
  const submittingRef = useRef(false);

  useEffect(() => {
    return subscribeAdaptiveChallenge((nextState) => {
      setChallengeState(nextState);
      if (nextState.open) {
        setErrorMessage(null);
        setSubmitting(false);
        setRetryingGateCheck(false);
        submittingRef.current = false;
        setResetKey((prev) => prev + 1);
      }
    });
  }, []);

  useScrollLock(challengeState.open);

  const isBlockingGate = Boolean(challengeState.blocking);

  const handleClose = useCallback(() => {
    if (submittingRef.current || isBlockingGate) return;
    settleAdaptiveTrustChallenge(false);
  }, [isBlockingGate]);

  useEffect(() => {
    if (!challengeState.open) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        if (!isBlockingGate) {
          handleClose();
        }
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [challengeState.open, handleClose, isBlockingGate]);

  const handleRetryStatusCheck = useCallback(async () => {
    if (retryingGateCheck) return;
    setRetryingGateCheck(true);
    setErrorMessage(null);
    try {
      await ensureVisitorTrustVerified({ force: true });
    } finally {
      setRetryingGateCheck(false);
    }
  }, [retryingGateCheck]);

  const handleTokenChange = useCallback(
    async (token: string | null) => {
      if (!token || submittingRef.current) {
        return;
      }

      submittingRef.current = true;
      setSubmitting(true);
      setErrorMessage(null);

      try {
        const response = await fetch("/api/trust/verify", {
          method: "POST",
          credentials: "include",
          headers: {
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ token, action: "trust_challenge" }),
        });

        const data = (await response.json().catch(() => null)) as {
          ok?: boolean;
          trustIssued?: boolean;
          expiresInSec?: number;
          error?: string;
        } | null;

        if (!response.ok || !data?.ok || !data?.trustIssued) {
          setErrorMessage(
            data?.error ||
              (data?.ok && !data?.trustIssued
                ? "Não foi possível emitir o cookie de segurança. Tente novamente."
                : "Não foi possível concluir a verificação. Tente novamente."),
          );
          setResetKey((prev) => prev + 1);
          return;
        }

        settleAdaptiveTrustChallenge(true, {
          expiresInSec:
            typeof data.expiresInSec === "number"
              ? data.expiresInSec
              : undefined,
        });
      } catch {
        setErrorMessage(
          "Falha de conexão ao validar a verificação. Tente novamente.",
        );
        setResetKey((prev) => prev + 1);
      } finally {
        submittingRef.current = false;
        setSubmitting(false);
      }
    },
    [],
  );

  if (!challengeState.open) {
    return null;
  }

  const isStepUp = challengeState.code === "STEP_UP_REQUIRED";
  const isGateErrorMode =
    isBlockingGate &&
    (challengeState.gateErrorKind === "misconfigured" ||
      challengeState.gateErrorKind === "network_error");

  const titleText = isBlockingGate
    ? "Verificação de segurança"
    : isStepUp
      ? "Confirme sua sessão para continuar"
      : "Verificação rápida de segurança";

  const descriptionText =
    challengeState.reason ||
    (isBlockingGate
      ? "Antes de acessar o HIKARI, confirme abaixo que você é uma pessoa real. A liberação vale por 7 dias neste navegador."
      : "Conclua a verificação abaixo para confirmar que você é uma pessoa real e evitar novos desafios nesta sessão.");

  return (
    <div
      data-testid={isBlockingGate ? "hikari-visitor-gate" : "hikari-adaptive-challenge"}
      className={cn(
        "fixed inset-0 flex items-center justify-center p-4",
        isBlockingGate
          ? "z-[130] bg-[#08070d]/95 backdrop-blur-md"
          : "z-[120] bg-black/75 backdrop-blur-sm",
      )}
      role="dialog"
      aria-modal="true"
      aria-labelledby="adaptive-challenge-title"
      onClick={(e) => {
        if (!isBlockingGate && e.target === e.currentTarget) {
          handleClose();
        }
      }}
    >
      {isBlockingGate && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 bg-[radial-gradient(ellipse_60%_45%_at_50%_18%,rgba(168,85,247,0.16),transparent_72%)]"
        />
      )}

      <div className="relative w-full max-w-md rounded-2xl border border-purple-500/25 bg-[#0f0c18] p-5 text-zinc-100 shadow-[0_24px_70px_rgba(0,0,0,0.82)] sm:p-6">
        {!isBlockingGate && (
          <button
            type="button"
            onClick={handleClose}
            disabled={submitting}
            aria-label="Fechar verificação de segurança"
            className="absolute right-3.5 top-3.5 flex size-8 items-center justify-center rounded-lg border border-white/10 bg-white/[0.04] text-zinc-400 transition-colors hover:border-white/20 hover:bg-white/[0.08] hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#c084fc] disabled:opacity-50"
          >
            <X className="size-4" />
          </button>
        )}

        {isBlockingGate && (
          <div className="mb-4 flex items-center justify-center border-b border-white/[0.07] pb-3">
            <Logo linkToHome={false} size="sm" pauseWhenOffscreen={false} />
          </div>
        )}

        <div className={cn("flex items-start gap-3", !isBlockingGate && "pr-8")}>
          <div className="flex size-10 shrink-0 items-center justify-center rounded-xl border border-purple-400/30 bg-purple-500/15 text-[#c084fc]">
            <ShieldCheck className="size-5" />
          </div>
          <div className="min-w-0">
            <h2
              id="adaptive-challenge-title"
              className="text-base font-semibold tracking-tight text-white"
            >
              {titleText}
            </h2>
            <p className="mt-1 text-xs leading-relaxed text-zinc-400">
              {descriptionText}
            </p>
          </div>
        </div>

        {isGateErrorMode ? (
          <div className="mt-4 space-y-3">
            <div className="flex items-start gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2.5 text-xs text-rose-200">
              <AlertCircle className="mt-0.5 size-4 shrink-0" />
              <span>{descriptionText}</span>
            </div>
            <button
              type="button"
              onClick={() => {
                void handleRetryStatusCheck();
              }}
              disabled={retryingGateCheck}
              className="inline-flex w-full items-center justify-center gap-2 rounded-xl border border-purple-400/35 bg-purple-500/20 px-4 py-2.5 text-xs font-semibold text-purple-100 transition-colors hover:bg-purple-500/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#c084fc] disabled:opacity-50"
            >
              {retryingGateCheck ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : (
                <RefreshCw className="size-3.5" />
              )}
              <span>
                {retryingGateCheck ? "Verificando..." : "Tentar novamente"}
              </span>
            </button>
          </div>
        ) : (
          <div className="mt-4">
            <TurnstileWidget
              action="trust_challenge"
              resetKey={resetKey}
              disabled={submitting}
              externalError={errorMessage}
              onTokenChange={(tok) => {
                void handleTokenChange(tok);
              }}
            />
          </div>
        )}

        {submitting && (
          <div className="mt-3 flex items-center justify-center gap-2 rounded-xl border border-purple-400/20 bg-purple-500/10 px-3 py-2 text-xs font-medium text-purple-200">
            <Loader2 className="size-3.5 animate-spin" />
            <span>Validando navegador confiável...</span>
          </div>
        )}

        {errorMessage && !submitting && !isGateErrorMode && (
          <div className="mt-3 flex items-center justify-between gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
            <span className="inline-flex items-center gap-1.5">
              <AlertCircle className="size-3.5 shrink-0" />
              <span>{errorMessage}</span>
            </span>
            <button
              type="button"
              onClick={() => {
                setErrorMessage(null);
                setResetKey((prev) => prev + 1);
              }}
              className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-white/15 bg-white/[0.06] px-2.5 py-1 text-[11px] font-medium text-white transition-colors hover:bg-white/[0.12]"
            >
              <RefreshCw className="size-3" />
              <span>Tentar</span>
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

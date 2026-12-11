import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { createPortal } from "react-dom";
import { AlertCircle, CheckCircle2, Flag, Loader2, X } from "lucide-react";
import { getBearerToken } from "@/lib/auth/client";
import { fetchWithAdaptiveChallenge } from "@/lib/security/adaptive-challenge-client";
import { useScrollLock } from "@/lib/scroll-lock";
import {
  EPISODE_REPORT_DESCRIPTION_MAX_LENGTH,
  EPISODE_REPORT_OTHER_MIN_LENGTH,
  EPISODE_REPORT_REASONS,
  type EpisodeReportReason,
} from "@/lib/episode-report";
import { cn } from "@/lib/utils";

export interface EpisodeReportModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  animeId: string;
  internalAnimeId?: string | null;
  animeTitle?: string | null;
  episodeId?: string | null;
  episodeNumber: number;
  hikariPlayerEpisodeId?: string | null;
}

export function EpisodeReportModal({
  open,
  onOpenChange,
  animeId,
  internalAnimeId,
  animeTitle,
  episodeId,
  episodeNumber,
  hikariPlayerEpisodeId,
}: EpisodeReportModalProps) {
  useScrollLock(open);

  if (!open || typeof document === "undefined") {
    return null;
  }

  return createPortal(
    <EpisodeReportDialogBody
      key={`${animeId}:${episodeId ?? ""}:${episodeNumber}`}
      onOpenChange={onOpenChange}
      animeId={animeId}
      internalAnimeId={internalAnimeId}
      animeTitle={animeTitle}
      episodeId={episodeId}
      episodeNumber={episodeNumber}
      hikariPlayerEpisodeId={hikariPlayerEpisodeId}
    />,
    document.body,
  );
}

type EpisodeReportDialogBodyProps = Omit<EpisodeReportModalProps, "open">;

function EpisodeReportDialogBody({
  onOpenChange,
  animeId,
  internalAnimeId,
  animeTitle,
  episodeId,
  episodeNumber,
  hikariPlayerEpisodeId,
}: EpisodeReportDialogBodyProps) {
  const [selectedReason, setSelectedReason] =
    useState<EpisodeReportReason | null>(null);
  const [description, setDescription] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [submittedSuccessfully, setSubmittedSuccessfully] = useState(false);

  const submitLockRef = useRef(false);
  const firstOptionRef = useRef<HTMLButtonElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const titleId = useId();
  const descriptionId = useId();
  const textareaId = useId();

  const requestClose = useCallback(() => {
    if (isSubmitting || submitLockRef.current) {
      return;
    }
    onOpenChange(false);
  }, [isSubmitting, onOpenChange]);

  // Foca a primeira opção ao abrir e restaura o foco ao fechar sem provocar rolagem
  useEffect(() => {
    const previousFocused =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;

    const raf = window.requestAnimationFrame(() => {
      firstOptionRef.current?.focus({ preventScroll: true });
    });

    return () => {
      window.cancelAnimationFrame(raf);
      if (previousFocused && typeof previousFocused.focus === "function") {
        window.requestAnimationFrame(() => {
          previousFocused.focus({ preventScroll: true });
        });
      }
    };
  }, []);

  // Bloqueia Escape durante o envio para evitar fechamento acidental
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      if (!isSubmitting && !submitLockRef.current) {
        onOpenChange(false);
      }
    };

    window.addEventListener("keydown", handleKeyDown, { capture: true });
    return () => {
      window.removeEventListener("keydown", handleKeyDown, { capture: true });
    };
  }, [isSubmitting, onOpenChange]);

  const trimmedDescription = description.trim();
  const isOtherSelected = selectedReason === "other";
  const isOtherDescriptionValid =
    !isOtherSelected ||
    (trimmedDescription.length >= EPISODE_REPORT_OTHER_MIN_LENGTH &&
      trimmedDescription.length <= EPISODE_REPORT_DESCRIPTION_MAX_LENGTH);

  const canSubmit =
    Boolean(selectedReason) && isOtherDescriptionValid && !isSubmitting;

  const handleSelectReason = (reason: EpisodeReportReason) => {
    if (isSubmitting) return;
    setSelectedReason(reason);
    if (errorMessage) {
      setErrorMessage(null);
    }
    if (reason === "other") {
      window.requestAnimationFrame(() => {
        textareaRef.current?.focus({ preventScroll: true });
      });
    }
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isSubmitting || submitLockRef.current) {
      return;
    }

    if (!selectedReason) {
      setErrorMessage("Selecione qual problema você encontrou antes de enviar.");
      return;
    }

    if (
      selectedReason === "other" &&
      trimmedDescription.length < EPISODE_REPORT_OTHER_MIN_LENGTH
    ) {
      setErrorMessage(
        `Descreva o problema encontrado (mínimo de ${EPISODE_REPORT_OTHER_MIN_LENGTH} caracteres).`,
      );
      return;
    }

    submitLockRef.current = true;
    setIsSubmitting(true);
    setErrorMessage(null);

    try {
      const token = getBearerToken();
      const response = await fetchWithAdaptiveChallenge("/api/episode-report", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          animeId,
          internalAnimeId: internalAnimeId || null,
          animeTitle: animeTitle || null,
          episodeId: episodeId || null,
          episodeNumber,
          hikariPlayerEpisodeId: hikariPlayerEpisodeId || null,
          reason: selectedReason,
          description: selectedReason === "other" ? trimmedDescription : null,
        }),
      });

      const contentType = response.headers.get("content-type") || "";
      let parsed: { ok?: boolean; error?: string } | null = null;
      if (contentType.toLowerCase().includes("application/json")) {
        parsed = (await response.json().catch(() => null)) as {
          ok?: boolean;
          error?: string;
        } | null;
      }

      if (!response.ok || !parsed || parsed.ok !== true) {
        const fallbackError =
          response.status >= 500
            ? "Não foi possível enviar o relato no momento. Tente novamente em instantes."
            : !parsed
              ? "Resposta inválida do servidor. Tente novamente."
              : "Não foi possível enviar o relato.";
        setErrorMessage(parsed?.error || fallbackError);
        return;
      }

      // Limpa os dados após envio bem-sucedido mantendo confirmação visual visível
      setSelectedReason(null);
      setDescription("");
      setErrorMessage(null);
      setSubmittedSuccessfully(true);
    } catch {
      setErrorMessage(
        "Erro de conexão ao enviar o relato. Verifique sua internet e tente novamente.",
      );
    } finally {
      submitLockRef.current = false;
      setIsSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          requestClose();
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        data-episode-report-dialog="true"
        className="relative w-full max-w-[420px] max-h-[90dvh] overflow-y-auto rounded-2xl border border-[#a855f7]/25 bg-[#0e0c16] p-5 text-white shadow-[0_24px_64px_rgba(0,0,0,0.78)]"
      >
        <button
          type="button"
          onClick={requestClose}
          disabled={isSubmitting}
          aria-label="Fechar janela"
          className="absolute top-3.5 right-3.5 inline-flex size-8 items-center justify-center rounded-lg text-zinc-400 transition-colors hover:bg-white/[0.07] hover:text-white disabled:pointer-events-none disabled:opacity-40 cursor-pointer"
        >
          <X className="size-4" aria-hidden="true" />
        </button>

        <div className="flex items-start gap-3 pr-8">
          <div className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg border border-[#a855f7]/30 bg-[#a855f7]/15 text-[#c084fc]">
            <Flag className="size-4" aria-hidden="true" />
          </div>
          <div className="min-w-0">
            <h2
              id={titleId}
              className="font-display text-base sm:text-lg font-bold tracking-tight text-white"
            >
              Reportar episódio
            </h2>
            <p
              id={descriptionId}
              className="mt-0.5 text-xs sm:text-[13px] text-zinc-400"
            >
              Qual problema você encontrou?
            </p>
          </div>
        </div>

        {submittedSuccessfully ? (
          <div
            role="status"
            aria-live="polite"
            className="mt-5 space-y-4 border-t border-white/10 pt-5"
          >
            <div className="flex items-start gap-3 rounded-xl border border-[#a855f7]/35 bg-[#a855f7]/12 p-3.5">
              <CheckCircle2
                className="mt-0.5 size-5 shrink-0 text-[#c084fc]"
                aria-hidden="true"
              />
              <div className="min-w-0">
                <p className="text-sm font-semibold text-white">
                  Relato enviado com sucesso
                </p>
                <p className="mt-1 text-xs leading-relaxed text-zinc-300">
                  Obrigado por avisar. Nossa equipe administrativa analisará este episódio em breve.
                </p>
              </div>
            </div>

            <div className="flex justify-end">
              <button
                type="button"
                onClick={requestClose}
                className="inline-flex h-9 items-center justify-center rounded-xl border border-[#a855f7]/45 bg-[#a855f7]/20 px-4 text-xs font-semibold text-white transition-colors hover:bg-[#a855f7]/30 cursor-pointer"
              >
                Fechar
              </button>
            </div>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="mt-4 space-y-3.5" noValidate>
            <div
              role="radiogroup"
              aria-labelledby={descriptionId}
              className="space-y-2"
            >
              {EPISODE_REPORT_REASONS.map((option, index) => {
                const isSelected = selectedReason === option.id;
                return (
                  <button
                    key={option.id}
                    ref={index === 0 ? firstOptionRef : undefined}
                    type="button"
                    role="radio"
                    aria-checked={isSelected}
                    disabled={isSubmitting}
                    onClick={() => handleSelectReason(option.id)}
                    className={cn(
                      "flex w-full items-center gap-3 rounded-xl border px-3.5 py-2.5 text-left text-xs sm:text-[13px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#c084fc] disabled:cursor-not-allowed disabled:opacity-60 cursor-pointer",
                      isSelected
                        ? "border-[#a855f7]/75 bg-[#a855f7]/18 text-white shadow-[0_0_0_1px_rgba(168,85,247,0.22)]"
                        : "border-white/10 bg-white/[0.025] text-zinc-300 hover:border-[#a855f7]/35 hover:bg-white/[0.05] hover:text-white",
                    )}
                  >
                    <span
                      aria-hidden="true"
                      className={cn(
                        "flex size-4 shrink-0 items-center justify-center rounded-full border transition-colors",
                        isSelected
                          ? "border-[#c084fc] bg-[#a855f7]"
                          : "border-zinc-500 bg-transparent",
                      )}
                    >
                      {isSelected && (
                        <span className="size-1.5 rounded-full bg-white" />
                      )}
                    </span>
                    <span className="min-w-0 leading-snug">{option.label}</span>
                  </button>
                );
              })}
            </div>

            {isOtherSelected && (
              <div className="space-y-1.5 pt-0.5">
                <div className="flex items-center justify-between gap-2">
                  <label
                    htmlFor={textareaId}
                    className="text-xs font-medium text-zinc-200"
                  >
                    Descreva o problema{" "}
                    <span className="text-[#c084fc]">(obrigatório)</span>
                  </label>
                  <span className="text-[11px] text-zinc-400">
                    {description.length}/{EPISODE_REPORT_DESCRIPTION_MAX_LENGTH}
                  </span>
                </div>
                <textarea
                  ref={textareaRef}
                  id={textareaId}
                  value={description}
                  disabled={isSubmitting}
                  maxLength={EPISODE_REPORT_DESCRIPTION_MAX_LENGTH}
                  rows={3}
                  onChange={(event) => {
                    setDescription(event.target.value);
                    if (errorMessage) {
                      setErrorMessage(null);
                    }
                  }}
                  placeholder="Explique brevemente o que aconteceu neste episódio..."
                  className="w-full resize-none rounded-xl border border-white/12 bg-black/45 px-3 py-2.5 text-xs leading-relaxed text-white placeholder:text-zinc-500 focus:border-[#a855f7]/75 focus:outline-none disabled:cursor-not-allowed disabled:opacity-60"
                />
                {trimmedDescription.length > 0 &&
                  trimmedDescription.length < EPISODE_REPORT_OTHER_MIN_LENGTH && (
                    <p className="text-[11px] text-amber-300">
                      Informe pelo menos {EPISODE_REPORT_OTHER_MIN_LENGTH} caracteres.
                    </p>
                  )}
              </div>
            )}

            {errorMessage && (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-xl border border-rose-500/35 bg-rose-500/12 px-3 py-2.5 text-xs leading-relaxed text-rose-200"
              >
                <AlertCircle
                  className="mt-0.5 size-4 shrink-0 text-rose-300"
                  aria-hidden="true"
                />
                <span>{errorMessage}</span>
              </div>
            )}

            <div className="flex items-center justify-end gap-2 border-t border-white/10 pt-3.5">
              <button
                type="submit"
                disabled={!canSubmit}
                className={cn(
                  "ml-auto inline-flex h-9 items-center justify-center gap-1.5 rounded-xl px-4 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#c084fc]",
                  canSubmit
                    ? "bg-gradient-to-r from-[#8b5cf6] to-[#a855f7] text-white hover:brightness-110 cursor-pointer"
                    : "border border-white/10 bg-white/[0.05] text-zinc-500 cursor-not-allowed",
                )}
              >
                {isSubmitting ? (
                  <>
                    <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                    <span>Enviando...</span>
                  </>
                ) : (
                  <span>Enviar</span>
                )}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}

export default EpisodeReportModal;

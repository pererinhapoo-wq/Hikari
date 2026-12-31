import { memo, useMemo, useState } from "react";
import { FavoritePhotoFrame } from "@/components/anime/PhotoFavoriteOverlay";
import { HikariImage } from "@/components/ui/hikari-image";
import type { AnimeCharacter } from "@/lib/types";
import { cn } from "@/lib/utils";

export type VoiceActorLanguageKey = "jp" | "pt-br";

interface ResolvedVoiceEntry {
  key: string;
  actorId: string | number;
  actorName: string;
  actorNative?: string;
  actorImage?: string;
  languageLabel: string;
  characterName: string;
  characterRole: string;
  characterId: number;
}

function normalizeLanguage(raw: string | null | undefined): VoiceActorLanguageKey | null {
  const value = (raw || "").trim().toLowerCase();
  if (!value) return null;
  if (
    value === "japanese" ||
    value === "japonês" ||
    value === "japones" ||
    value === "ja" ||
    value === "jp"
  ) {
    return "jp";
  }
  if (
    value.includes("portuguese") ||
    value.includes("português") ||
    value.includes("portugues") ||
    value === "pt-br" ||
    value === "pt_br" ||
    value === "br"
  ) {
    return "pt-br";
  }
  return null;
}

function roleLabelPt(role: string | null | undefined): string {
  const norm = (role || "").trim().toUpperCase();
  if (norm === "MAIN") return "Protagonista";
  if (norm === "SUPPORTING") return "Secundário";
  return role?.trim() || "Personagem";
}

function getInitials(name: string): string {
  return name
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() || "")
    .join("");
}

export interface AnimeVoiceActorsSectionProps {
  characters: AnimeCharacter[];
  isVoiceActorFavorite: (actorId: string | number) => boolean;
  onToggleVoiceActorFavorite: (entry: {
    actorId: string | number;
    actorName: string;
    actorImage?: string;
    language: VoiceActorLanguageKey;
  }) => void;
  onSelectVoiceActor?: (entry: {
    actorId: string | number;
    actorName: string;
    actorImage?: string;
  }) => void;
  className?: string;
}

export const AnimeVoiceActorsSection = memo(function AnimeVoiceActorsSection({
  characters,
  isVoiceActorFavorite,
  onToggleVoiceActorFavorite,
  onSelectVoiceActor,
  className,
}: AnimeVoiceActorsSectionProps) {
  const { jpEntries, ptEntries } = useMemo(() => {
    const jp: ResolvedVoiceEntry[] = [];
    const pt: ResolvedVoiceEntry[] = [];

    for (const ch of characters) {
      const charRole = roleLabelPt(ch.role);
      const list = Array.isArray(ch.voiceActors) ? ch.voiceActors : [];

      for (const va of list) {
        const lang = normalizeLanguage(va.language);
        const actorId = va.id ?? `${ch.id}-${va.name.full}`;
        const entry: ResolvedVoiceEntry = {
          key: `${lang || "other"}-${ch.id}-${actorId}`,
          actorId,
          actorName: va.name.full,
          actorNative: va.name.native?.trim(),
          actorImage: va.image,
          languageLabel: lang === "pt-br" ? "Português (BR)" : "Japonês",
          characterName: ch.name.full,
          characterRole: charRole,
          characterId: ch.id,
        };

        if (lang === "pt-br") {
          pt.push(entry);
        } else if (lang === "jp") {
          jp.push(entry);
        }
      }

      if (ch.voiceActor) {
        const lang = normalizeLanguage(ch.voiceActor.language);
        const actorId = ch.voiceActor.id;
        const alreadyAdded = (lang === "pt-br" ? pt : jp).some(
          (item) => item.characterId === ch.id && item.actorId === actorId,
        );
        if (!alreadyAdded && lang) {
          const fallbackEntry: ResolvedVoiceEntry = {
            key: `${lang}-primary-${ch.id}-${actorId}`,
            actorId,
            actorName: ch.voiceActor.name.full,
            actorNative: ch.voiceActor.name.native?.trim(),
            actorImage: ch.voiceActor.image,
            languageLabel: lang === "pt-br" ? "Português (BR)" : "Japonês",
            characterName: ch.name.full,
            characterRole: charRole,
            characterId: ch.id,
          };
          if (lang === "pt-br") pt.push(fallbackEntry);
          else jp.push(fallbackEntry);
        }
      }
    }

    return { jpEntries: jp, ptEntries: pt };
  }, [characters]);

  const hasJp = jpEntries.length > 0;
  const hasPt = ptEntries.length > 0;
  const [selectedLang, setSelectedLang] = useState<VoiceActorLanguageKey>(
    hasJp ? "jp" : "pt-br",
  );

  if (!hasJp && !hasPt) {
    return null;
  }

  const activeLang: VoiceActorLanguageKey =
    selectedLang === "pt-br" && hasPt ? "pt-br" : hasJp ? "jp" : "pt-br";
  const entries = activeLang === "pt-br" ? ptEntries : jpEntries;

  return (
    <section
      aria-labelledby="voice-actors-heading"
      className={cn("space-y-3", className)}
    >
      <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-white/[0.07] pb-2">
        <div className="flex items-baseline gap-2.5 min-w-0">
          <h2
            id="voice-actors-heading"
            className="font-display text-base sm:text-lg font-semibold tracking-tight text-fg"
          >
            Dubladores
          </h2>
          <span className="text-xs font-medium tabular-nums text-subtle">
            {entries.length}
          </span>
        </div>

        {/* Preserved interactive language selector: Japonês / Português (BR) */}
        <div
          role="tablist"
          aria-label="Idioma dos dubladores"
          className="inline-flex items-center gap-0.5 rounded-lg border border-white/[0.08] bg-surface p-0.5"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeLang === "jp"}
            disabled={!hasJp}
            onClick={() => setSelectedLang("jp")}
            className={cn(
              "rounded-md px-2.5 py-1 text-xs font-medium whitespace-nowrap shrink-0",
              "transition-[background-color,color] duration-160 ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple-400",
              activeLang === "jp"
                ? "bg-purple-500/22 text-purple-100 shadow-[inset_0_0_0_1px_rgba(168,85,247,0.35)]"
                : "text-muted [@media(hover:hover)_and_(pointer:fine)]:hover:text-fg disabled:opacity-40 disabled:cursor-not-allowed",
            )}
          >
            Japonês
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeLang === "pt-br"}
            disabled={!hasPt}
            onClick={() => setSelectedLang("pt-br")}
            className={cn(
              "rounded-md px-2.5 py-1 text-xs font-medium whitespace-nowrap shrink-0",
              "transition-[background-color,color] duration-160 ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple-400",
              activeLang === "pt-br"
                ? "bg-purple-500/22 text-purple-100 shadow-[inset_0_0_0_1px_rgba(168,85,247,0.35)]"
                : "text-muted [@media(hover:hover)_and_(pointer:fine)]:hover:text-fg disabled:opacity-40 disabled:cursor-not-allowed",
            )}
          >
            Português (BR)
          </button>
        </div>
      </div>

      <div
        key={activeLang}
        role="tabpanel"
        className="hikari-soft-fade grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3 sm:gap-2.5"
      >
        {entries.map((entry) => {
          const fav = isVoiceActorFavorite(entry.actorId);
          return (
            <article
              key={entry.key}
              onClick={
                onSelectVoiceActor
                  ? () =>
                      onSelectVoiceActor({
                        actorId: entry.actorId,
                        actorName: entry.actorName,
                        actorImage: entry.actorImage,
                      })
                  : undefined
              }
              className={cn(
                "group relative flex items-center gap-3 rounded-xl border border-white/[0.07] bg-surface/80 p-2 min-w-0",
                "transition-[background-color,border-color,transform] duration-180 ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none motion-reduce:transform-none",
                "[@media(hover:hover)_and_(pointer:fine)]:hover:border-purple-400/35 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-elevated/90",
                onSelectVoiceActor && "cursor-pointer",
              )}
            >
              {/* Small compact 1:1 square photo with subtle rounded corners (never circular) */}
              <FavoritePhotoFrame
                favoriteId={`va-${entry.actorId}`}
                isFavorite={fav}
                favoriteAriaLabel={
                  fav
                    ? `Remover ${entry.actorName} dos favoritos`
                    : `Adicionar ${entry.actorName} aos favoritos`
                }
                onToggleFavorite={() =>
                  onToggleVoiceActorFavorite({
                    actorId: entry.actorId,
                    actorName: entry.actorName,
                    actorImage: entry.actorImage,
                    language: activeLang,
                  })
                }
                className="size-14 sm:size-[60px] rounded-lg border border-white/10 bg-[#141122]"
              >
                <HikariImage
                  src={entry.actorImage}
                  alt={entry.actorName}
                  width={60}
                  height={60}
                  loading="lazy"
                  decoding="async"
                  referrerPolicy="no-referrer"
                  className="size-full object-cover object-top transition-transform duration-200 ease-[cubic-bezier(0.16,1,0.3,1)] [@media(hover:hover)_and_(pointer:fine)]:group-hover:scale-[1.04] motion-reduce:transition-none motion-reduce:transform-none"
                  fallback={
                    <div className="flex size-full flex-col items-center justify-center bg-gradient-to-br from-[#1f1733] via-[#151126] to-[#0d0a17] select-none">
                      <span className="text-xs font-semibold tracking-wider text-purple-200/90">
                        {getInitials(entry.actorName)}
                      </span>
                      <span className="mt-0.5 text-[9px] font-medium tracking-wide text-subtle">
                        {activeLang === "pt-br" ? "BR" : "JP"}
                      </span>
                    </div>
                  }
                />
              </FavoritePhotoFrame>

              {/* Right-hand voice actor details + character association */}
              <div className="flex min-w-0 flex-1 flex-col justify-center gap-0.5 py-0.5">
                <h3
                  className="truncate text-[13px] sm:text-sm font-semibold leading-tight text-fg [@media(hover:hover)_and_(pointer:fine)]:group-hover:text-purple-200 transition-colors duration-150 motion-reduce:transition-none"
                  title={entry.actorName}
                >
                  {entry.actorName}
                </h3>

                <p className="flex items-center gap-1.5 truncate text-[11.5px] leading-snug text-muted">
                  <span className="truncate font-medium text-zinc-300">
                    {entry.characterName}
                  </span>
                  <span aria-hidden="true" className="text-white/20">
                    ·
                  </span>
                  <span className="shrink-0 text-subtle">
                    {entry.characterRole}
                  </span>
                </p>

                {entry.actorNative && (
                  <p className="truncate text-[10.5px] leading-tight text-subtle font-[var(--font-jp)]">
                    {entry.actorNative}
                  </p>
                )}
              </div>
            </article>
          );
        })}
      </div>
    </section>
  );
});

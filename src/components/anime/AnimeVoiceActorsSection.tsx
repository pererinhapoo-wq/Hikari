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
    const jpMap = new Map<
      string,
      Omit<ResolvedVoiceEntry, "characterName"> & {
        characters: Set<string>;
        isMain: boolean;
      }
    >();
    const ptMap = new Map<
      string,
      Omit<ResolvedVoiceEntry, "characterName"> & {
        characters: Set<string>;
        isMain: boolean;
      }
    >();

    const register = (
      lang: VoiceActorLanguageKey,
      actor: {
        id?: string | number | null;
        name: { full: string; native?: string | null };
        image?: string;
      },
      ch: AnimeCharacter,
      charRole: string,
    ) => {
      const actorName = actor.name.full?.trim();
      if (!actorName) return;
      const targetMap = lang === "pt-br" ? ptMap : jpMap;
      const dedupKey = actor.id
        ? `id:${String(actor.id).trim()}`
        : `name:${actorName.toLowerCase()}`;
      const isMain = (ch.role || "").trim().toUpperCase() === "MAIN";
      const existing = targetMap.get(dedupKey);
      if (existing) {
        if (ch.name.full?.trim()) existing.characters.add(ch.name.full.trim());
        if (isMain && !existing.isMain) {
          existing.isMain = true;
          existing.characterRole = charRole;
        }
        if (!existing.actorImage && actor.image) existing.actorImage = actor.image;
        if (!existing.actorNative && actor.name.native?.trim()) {
          existing.actorNative = actor.name.native.trim();
        }
        return;
      }

      const actorId = actor.id ?? `${ch.id}-${actorName}`;
      targetMap.set(dedupKey, {
        key: `${lang}-${dedupKey}`,
        actorId,
        actorName,
        actorNative: actor.name.native?.trim() || undefined,
        actorImage: actor.image,
        languageLabel: lang === "pt-br" ? "Português (BR)" : "Japonês",
        characterRole: charRole,
        characterId: ch.id,
        characters: new Set(ch.name.full?.trim() ? [ch.name.full.trim()] : []),
        isMain,
      });
    };

    for (const ch of characters) {
      const charRole = roleLabelPt(ch.role);
      const list = Array.isArray(ch.voiceActors) ? ch.voiceActors : [];

      for (const va of list) {
        const lang = normalizeLanguage(va.language);
        if (lang === "pt-br" || lang === "jp") {
          register(lang, va, ch, charRole);
        }
      }

      if (ch.voiceActor) {
        const lang = normalizeLanguage(ch.voiceActor.language);
        if (lang === "pt-br" || lang === "jp") {
          register(lang, ch.voiceActor, ch, charRole);
        }
      }
    }

    const finalize = (
      map: typeof jpMap,
    ): ResolvedVoiceEntry[] =>
      Array.from(map.values())
        .sort((a, b) => Number(b.isMain) - Number(a.isMain))
        .map(({ characters: chars, isMain: _isMain, ...rest }) => ({
          ...rest,
          characterName: Array.from(chars).join(" · "),
        }));

    return { jpEntries: finalize(jpMap), ptEntries: finalize(ptMap) };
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
      className={cn("space-y-2.5", className)}
    >
      <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-white/[0.06] pb-1.5">
        <div className="flex items-baseline gap-2 min-w-0">
          <h2
            id="voice-actors-heading"
            className="font-display text-[15px] sm:text-[17px] font-semibold tracking-tight text-fg"
          >
            Dubladores
          </h2>
          <span className="text-[11.5px] font-medium tabular-nums text-subtle">
            {entries.length}
          </span>
        </div>

        {/* Preserved interactive language selector: Japonês / Português (BR) */}
        <div
          role="tablist"
          aria-label="Idioma dos dubladores"
          className="inline-flex items-center gap-0.5 rounded-lg border border-white/[0.07] bg-[#0c0a14] p-0.5"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeLang === "jp"}
            disabled={!hasJp}
            onClick={() => setSelectedLang("jp")}
            className={cn(
              "rounded-md px-2.5 py-1 text-[11.5px] font-medium whitespace-nowrap shrink-0",
              "transition-[background-color,color,box-shadow] duration-160 ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple-400",
              activeLang === "jp"
                ? "bg-purple-500/18 text-purple-100 shadow-[inset_0_0_0_1px_rgba(168,85,247,0.32)]"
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
              "rounded-md px-2.5 py-1 text-[11.5px] font-medium whitespace-nowrap shrink-0",
              "transition-[background-color,color,box-shadow] duration-160 ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple-400",
              activeLang === "pt-br"
                ? "bg-purple-500/18 text-purple-100 shadow-[inset_0_0_0_1px_rgba(168,85,247,0.32)]"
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
        className="hikari-soft-fade grid grid-cols-1 gap-1.5 sm:grid-cols-2 lg:grid-cols-3 sm:gap-2"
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
                "group relative flex items-center gap-2.5 rounded-lg border border-white/[0.06] bg-gradient-to-br from-[#120f1e]/95 to-[#0c0a14]/90 p-1.5 min-w-0",
                "shadow-[inset_0_1px_0_rgba(255,255,255,0.03)]",
                "transition-[background-color,background-image,border-color,box-shadow] duration-180 ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none",
                "[@media(hover:hover)_and_(pointer:fine)]:hover:border-purple-400/30 [@media(hover:hover)_and_(pointer:fine)]:hover:from-[#171327] [@media(hover:hover)_and_(pointer:fine)]:hover:to-[#100d1b] [@media(hover:hover)_and_(pointer:fine)]:hover:shadow-[0_4px_16px_rgba(0,0,0,0.32),inset_0_1px_0_rgba(192,132,252,0.08)]",
                onSelectVoiceActor && "cursor-pointer",
              )}
            >
              {/* Compact 1:1 square photo with discreet rounded corners */}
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
                className="size-12 sm:size-[52px] rounded-md border border-white/[0.08] bg-[#141122] ring-1 ring-inset ring-black/20"
              >
                <HikariImage
                  src={entry.actorImage}
                  alt={entry.actorName}
                  width={52}
                  height={52}
                  loading="lazy"
                  decoding="async"
                  referrerPolicy="no-referrer"
                  className="size-full object-cover object-top transition-transform duration-200 ease-[cubic-bezier(0.16,1,0.3,1)] [@media(hover:hover)_and_(pointer:fine)]:group-hover:scale-[1.04] motion-reduce:transition-none motion-reduce:transform-none"
                  fallback={
                    <div className="flex size-full flex-col items-center justify-center bg-gradient-to-br from-[#1f1733] via-[#151126] to-[#0d0a17] select-none">
                      <span className="text-[11px] font-semibold tracking-wider text-purple-200/90">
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
              <div className="flex min-w-0 flex-1 flex-col justify-center gap-0.5 pr-1">
                <h3
                  className="truncate text-[13px] font-semibold leading-snug tracking-[-0.01em] text-fg/95 [@media(hover:hover)_and_(pointer:fine)]:group-hover:text-purple-200 transition-colors duration-150 motion-reduce:transition-none"
                  title={entry.actorName}
                >
                  {entry.actorName}
                </h3>

                <p className="flex items-center gap-1.5 truncate text-[11px] leading-tight text-muted/90">
                  <span
                    className="truncate font-medium text-zinc-300/95"
                    title={entry.characterName}
                  >
                    {entry.characterName}
                  </span>
                  <span aria-hidden="true" className="text-white/18">
                    ·
                  </span>
                  <span className="shrink-0 text-subtle/90">
                    {entry.characterRole}
                  </span>
                </p>

                {entry.actorNative && (
                  <p className="truncate text-[10.5px] leading-tight text-subtle/85 font-[var(--font-jp)]">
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

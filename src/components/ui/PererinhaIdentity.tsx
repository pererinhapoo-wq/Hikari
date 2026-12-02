import { memo } from "react";
import { cn } from "@/lib/utils";

export interface PererinhaIdentityProps {
  className?: string;
}

export const PererinhaIdentity = memo(function PererinhaIdentity({
  className,
}: PererinhaIdentityProps) {
  return (
    <div
      className={cn(
        "inline-flex items-center gap-2 sm:gap-3 bg-transparent border-none p-0 shadow-none",
        className
      )}
      title="Pererinha — Proprietário & Criador do Hikari"
    >
      {/* 1. H metálico roxo 3D à esquerda (sem moldura circular ou ícone de app) */}
      <div className="relative shrink-0 flex items-center justify-center">
        <img
          src="/assets/identity/pererinha-full.webp"
          alt="Pererinha H"
          className="h-8 sm:h-10 lg:h-12 w-auto object-contain filter drop-shadow-[0_0_12px_rgba(168,85,247,0.85)] motion-safe:hover:scale-105 transition-transform duration-300"
          decoding="async"
        />
      </div>

      {/* 2. Nome Pererinha com degradê roxo luminoso e reflexo luminoso sutil */}
      <div className="relative flex items-center gap-1.5 sm:gap-2">
        <span className="bg-gradient-to-r from-purple-300 via-violet-200 to-fuchsia-350 bg-clip-text text-transparent font-black text-2xl sm:text-3xl lg:text-4xl tracking-tight drop-shadow-[0_2px_16px_rgba(168,85,247,0.7)] select-none">
          Pererinha
        </span>

        {/* 3. Pequena coroa metálica roxa 3D ligeiramente acima da linha das letras (sem emoji) */}
        <span className="relative -top-2 sm:-top-2.5 shrink-0" aria-hidden="true" title="Coroa Real">
          <svg
            viewBox="0 0 24 24"
            className="size-5 sm:size-6 text-purple-400 filter drop-shadow-[0_0_10px_rgba(168,85,247,0.95)] motion-safe:hover:scale-110 transition-transform duration-300"
            fill="url(#pererinhaCrownGradient)"
            xmlns="http://www.w3.org/2000/svg"
          >
            <defs>
              <linearGradient id="pererinhaCrownGradient" x1="0%" y1="0%" x2="100%" y2="100%">
                <stop offset="0%" stopColor="#d8b4fe" />
                <stop offset="50%" stopColor="#a855f7" />
                <stop offset="100%" stopColor="#c084fc" />
              </linearGradient>
            </defs>
            <path d="M5 16L3 5L8.5 10L12 4L15.5 10L21 5L19 16H5ZM19 19C19 19.5523 18.5523 20 18 20H6C5.44772 20 5 19.5523 5 19V18H19V19Z" />
          </svg>
        </span>
      </div>
    </div>
  );
});

PererinhaIdentity.displayName = "PererinhaIdentity";

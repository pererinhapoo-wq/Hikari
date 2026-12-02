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
        "inline-flex items-center gap-2 sm:gap-2.5 bg-transparent border-none p-0 shadow-none overflow-visible max-w-full",
        className
      )}
      title="Pererinha — Proprietário & Criador do Hikari"
    >
      {/* 1. H metálico roxo 3D à esquerda com mix-blend-mode screen para eliminar halo preto */}
      <div className="relative shrink-0 flex items-center justify-center overflow-visible">
        <img
          src="/assets/identity/pererinha-full.webp"
          alt="Pererinha H"
          className="h-7 sm:h-9 lg:h-10 w-auto object-contain filter drop-shadow-[0_0_8px_rgba(168,85,247,0.75)] contrast-125 brightness-110"
          style={{ mixBlendMode: "screen" }}
          decoding="async"
        />
      </div>

      {/* 2. Nome Pererinha com degradê roxo animado e sem cortes */}
      <div className="relative flex items-center gap-1.5 shrink-0 overflow-visible">
        <span className="pererinha-animated-name font-black text-xl sm:text-2xl lg:text-3xl tracking-tight select-none whitespace-nowrap">
          Pererinha
        </span>

        {/* 3. Coroa metálica roxa 3D refinada ligeiramente acima da linha das letras */}
        <span className="relative -top-1.5 sm:-top-2 shrink-0" aria-hidden="true" title="Coroa Real">
          <svg
            viewBox="0 0 28 24"
            className="size-4 sm:size-5 lg:size-6 text-purple-300 filter drop-shadow-[0_0_8px_rgba(168,85,247,0.9)] animate-pulse motion-reduce:animate-none"
            fill="url(#pererinhaCrownMetallic)"
            xmlns="http://www.w3.org/2000/svg"
          >
            <defs>
              <linearGradient id="pererinhaCrownMetallic" x1="0%" y1="0%" x2="100%" y2="100%">
                <stop offset="0%" stopColor="#e9d5ff" />
                <stop offset="30%" stopColor="#c084fc" />
                <stop offset="70%" stopColor="#9333ea" />
                <stop offset="100%" stopColor="#7e22ce" />
              </linearGradient>
            </defs>
            <path d="M4 18L2 5L8.5 11L14 3L19.5 11L26 5L24 18H4ZM3 20C3 20.5523 3.44772 21 4 21H24C24.5523 21 25 20.5523 25 20V19H3V20Z" />
            <circle cx="14" cy="3" r="1.5" fill="#f3e8ff" />
            <circle cx="8.5" cy="11" r="1.2" fill="#e9d5ff" />
            <circle cx="19.5" cy="11" r="1.2" fill="#e9d5ff" />
          </svg>
        </span>
      </div>

      <style>{`
        @keyframes pererinhaGradientShift {
          0% { background-position: 0% 50%; }
          50% { background-position: 100% 50%; }
          100% { background-position: 0% 50%; }
        }
        .pererinha-animated-name {
          background: linear-gradient(135deg, #d8b4fe 0%, #a855f7 35%, #f0abfc 50%, #9333ea 75%, #c084fc 100%);
          background-size: 200% auto;
          color: transparent;
          -webkit-background-clip: text;
          background-clip: text;
          animation: pererinhaGradientShift 6s ease infinite;
        }
        @media (prefers-reduced-motion: reduce) {
          .pererinha-animated-name {
            animation: none;
            background-position: 0% 50%;
          }
        }
      `}</style>
    </div>
  );
});

PererinhaIdentity.displayName = "PererinhaIdentity";

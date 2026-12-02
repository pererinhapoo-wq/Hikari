import { memo, useId } from "react";
import { cn } from "@/lib/utils";

export interface PererinhaIdentityProps {
  className?: string;
}

export const PererinhaIdentity = memo(function PererinhaIdentity({
  className,
}: PererinhaIdentityProps) {
  const uid = useId().replace(/:/g, "");
  const gradBack = `pererinhaCrownBack-${uid}`;
  const gradLeft = `pererinhaCrownLeft-${uid}`;
  const gradCenterL = `pererinhaCrownCenterL-${uid}`;
  const gradCenterR = `pererinhaCrownCenterR-${uid}`;
  const gradRight = `pererinhaCrownRight-${uid}`;
  const gradBand = `pererinhaCrownBand-${uid}`;
  const gradOrb = `pererinhaCrownOrb-${uid}`;
  const gradGem = `pererinhaCrownGem-${uid}`;

  return (
    <div
      className={cn(
        "inline-flex items-baseline bg-transparent border-none p-0 shadow-none overflow-visible max-w-full",
        className,
      )}
      title="Pererinha — Proprietário & Criador do Hikari"
    >
      {/* Composição tipográfica integrada: Nome Pererinha + coroa metálica roxa 3D sobre as letras finais */}
      <span className="relative inline-block pt-[0.44em] pr-[0.36em] font-black text-xl sm:text-2xl lg:text-3xl tracking-tight leading-none select-none overflow-visible">
        <span className="relative inline-block overflow-visible">
          <span className="pererinha-name-base whitespace-nowrap">
            Pererinha
          </span>
          <span
            aria-hidden="true"
            className="pererinha-name-sheen pointer-events-none absolute inset-0 whitespace-nowrap"
          >
            Pererinha
          </span>
        </span>

        {/* Coroa metálica roxa 3D integrada acima das letras finais, completamente estável */}
        <span
          aria-hidden="true"
          className="pointer-events-none absolute right-[0.01em] top-[0.02em] w-[0.74em] h-[0.54em]"
        >
          <svg
            viewBox="0 0 36 26"
            className="h-full w-full overflow-visible drop-shadow-[0_2px_3px_rgba(8,4,20,0.85)] drop-shadow-[0_0_5px_rgba(168,85,247,0.45)]"
            fill="none"
            xmlns="http://www.w3.org/2000/svg"
          >
            <defs>
              <linearGradient
                id={gradBack}
                x1="50%"
                y1="0%"
                x2="50%"
                y2="100%"
              >
                <stop offset="0%" stopColor="#6b21a8" />
                <stop offset="55%" stopColor="#4c1d95" />
                <stop offset="100%" stopColor="#2e1065" />
              </linearGradient>

              <linearGradient
                id={gradLeft}
                x1="0%"
                y1="0%"
                x2="100%"
                y2="100%"
              >
                <stop offset="0%" stopColor="#faf5ff" />
                <stop offset="30%" stopColor="#d8b4fe" />
                <stop offset="75%" stopColor="#a855f7" />
                <stop offset="100%" stopColor="#6b21a8" />
              </linearGradient>

              <linearGradient
                id={gradCenterL}
                x1="0%"
                y1="0%"
                x2="100%"
                y2="100%"
              >
                <stop offset="0%" stopColor="#ffffff" />
                <stop offset="22%" stopColor="#e9d5ff" />
                <stop offset="65%" stopColor="#a855f7" />
                <stop offset="100%" stopColor="#7e22ce" />
              </linearGradient>

              <linearGradient
                id={gradCenterR}
                x1="0%"
                y1="0%"
                x2="100%"
                y2="100%"
              >
                <stop offset="0%" stopColor="#c084fc" />
                <stop offset="45%" stopColor="#7e22ce" />
                <stop offset="100%" stopColor="#3b0764" />
              </linearGradient>

              <linearGradient
                id={gradRight}
                x1="0%"
                y1="0%"
                x2="100%"
                y2="100%"
              >
                <stop offset="0%" stopColor="#9333ea" />
                <stop offset="60%" stopColor="#581c87" />
                <stop offset="100%" stopColor="#3b0764" />
              </linearGradient>

              <linearGradient
                id={gradBand}
                x1="0%"
                y1="0%"
                x2="100%"
                y2="0%"
              >
                <stop offset="0%" stopColor="#3b0764" />
                <stop offset="22%" stopColor="#9333ea" />
                <stop offset="48%" stopColor="#f3e8ff" />
                <stop offset="72%" stopColor="#a855f7" />
                <stop offset="100%" stopColor="#3b0764" />
              </linearGradient>

              <radialGradient id={gradOrb} cx="35%" cy="30%" r="70%">
                <stop offset="0%" stopColor="#ffffff" />
                <stop offset="32%" stopColor="#e9d5ff" />
                <stop offset="70%" stopColor="#9333ea" />
                <stop offset="100%" stopColor="#3b0764" />
              </radialGradient>

              <radialGradient id={gradGem} cx="35%" cy="30%" r="70%">
                <stop offset="0%" stopColor="#fdf4ff" />
                <stop offset="40%" stopColor="#f0abfc" />
                <stop offset="80%" stopColor="#c026d3" />
                <stop offset="100%" stopColor="#581c87" />
              </radialGradient>
            </defs>

            {/* Profundidade traseira da coroa */}
            <path
              d="M9.5 17.5L12.5 8.5L18 14L23.5 8.5L26.5 17.5H9.5Z"
              fill={`url(#${gradBack})`}
            />

            {/* Faceta esquerda iluminada */}
            <path
              d="M6.2 18.8L3.8 7.8L12.2 13.6L18 18.8H6.2Z"
              fill={`url(#${gradLeft})`}
            />

            {/* Faceta direita sombreada */}
            <path
              d="M29.8 18.8L32.2 7.8L23.8 13.6L18 18.8H29.8Z"
              fill={`url(#${gradRight})`}
            />

            {/* Pico central facetado em duas inclinações */}
            <path
              d="M11.6 18.8L18 4.4V18.8H11.6Z"
              fill={`url(#${gradCenterL})`}
            />
            <path
              d="M18 4.4L24.4 18.8H18V4.4Z"
              fill={`url(#${gradCenterR})`}
            />

            {/* Reflexos especulares nas arestas superiores */}
            <path
              d="M3.8 7.8L12.2 13.6L18 4.4"
              stroke="#f5d0fe"
              strokeOpacity="0.72"
              strokeWidth="0.65"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <path
              d="M18 4.4L23.8 13.6L32.2 7.8"
              stroke="#c084fc"
              strokeOpacity="0.45"
              strokeWidth="0.55"
              strokeLinecap="round"
              strokeLinejoin="round"
            />

            {/* Aro curvado tridimensional */}
            <path
              d="M5.6 18.4C13.5 19.8 22.5 19.8 30.4 18.4L29.6 22.2C22.2 23.6 13.8 23.6 6.4 22.2L5.6 18.4Z"
              fill={`url(#${gradBand})`}
            />
            <path
              d="M5.9 18.5C13.6 19.9 22.4 19.9 30.1 18.5"
              stroke="#faf5ff"
              strokeOpacity="0.7"
              strokeWidth="0.65"
              strokeLinecap="round"
            />
            <path
              d="M6.6 22.2C13.9 23.5 22.1 23.5 29.4 22.2"
              stroke="#2e1065"
              strokeOpacity="0.9"
              strokeWidth="0.7"
              strokeLinecap="round"
            />

            {/* Detalhes luminosos discretos no aro */}
            <path
              d="M18 19.6L19.4 20.9L18 22.2L16.6 20.9Z"
              fill={`url(#${gradGem})`}
            />
            <circle cx="11.8" cy="20.6" r="0.65" fill="#e9d5ff" fillOpacity="0.85" />
            <circle cx="24.2" cy="20.6" r="0.65" fill="#d8b4fe" fillOpacity="0.7" />

            {/* Esferas metálicas 3D nas pontas */}
            <circle cx="18" cy="3.8" r="1.75" fill={`url(#${gradOrb})`} />
            <circle cx="3.6" cy="7.4" r="1.35" fill={`url(#${gradOrb})`} />
            <circle cx="32.4" cy="7.4" r="1.35" fill={`url(#${gradOrb})`} />
            <circle cx="12.5" cy="8.2" r="0.9" fill="#c084fc" fillOpacity="0.85" />
            <circle cx="23.5" cy="8.2" r="0.9" fill="#9333ea" fillOpacity="0.85" />
          </svg>
        </span>
      </span>
    </div>
  );
});

PererinhaIdentity.displayName = "PererinhaIdentity";

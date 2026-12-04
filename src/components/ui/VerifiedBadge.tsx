import { memo, useId } from "react";
import { resolveVerifiedPresentation } from "@/lib/identity/pererinha";
import { cn } from "@/lib/utils";

export type VerifiedBadgeSize = "xs" | "sm" | "md" | "lg";

export interface VerifiedBadgeProps {
  userId?: string | null;
  verifiedBlue?: boolean | null;
  size?: VerifiedBadgeSize;
  className?: string;
}

const SIZE_CLASSES: Record<VerifiedBadgeSize, string> = {
  xs: "size-3.5",
  sm: "size-4",
  md: "size-[18px]",
  lg: "size-[22px] sm:size-6",
};

const PIXEL_SIZES: Record<VerifiedBadgeSize, number> = {
  xs: 14,
  sm: 16,
  md: 18,
  lg: 24,
};

const SEAL_PATH =
  "M3.85 8.62a4 4 0 0 1 4.78-4.77 4 4 0 0 1 6.74 0 4 4 0 0 1 4.78 4.78 4 4 0 0 1 0 6.74 4 4 0 0 1-4.77 4.78 4 4 0 0 1-6.75 0 4 4 0 0 1-4.78-4.77 4 4 0 0 1 0-6.76Z";

const CHECK_PATH = "M8.55 12.35 L11.05 14.85 L15.85 9.65";

export const VerifiedBadge = memo(function VerifiedBadge({
  userId,
  verifiedBlue = false,
  size = "lg",
  className,
}: VerifiedBadgeProps) {
  const presentation = resolveVerifiedPresentation({ userId, verifiedBlue });
  const uid = useId().replace(/:/g, "");

  if (presentation === "none") {
    return null;
  }

  const px = PIXEL_SIZES[size];
  const sizeClass = SIZE_CLASSES[size];

  if (presentation === "pererinha") {
    const gradBody = `vbPererinhaBody-${uid}`;
    const gradRim = `vbPererinhaRim-${uid}`;
    const gradBevel = `vbPererinhaBevel-${uid}`;
    const gradStaticGlint = `vbPererinhaGlint-${uid}`;
    const gradSheen = `vbPererinhaSheen-${uid}`;
    const gradCheck = `vbPererinhaCheck-${uid}`;
    const maskId = `vbPererinhaMask-${uid}`;

    return (
      <span
        className={cn("hikari-badge-slot select-none", sizeClass, className)}
        title="Perfil Oficial Verificado — Pererinha"
        aria-label="Perfil Oficial Verificado — Pererinha"
        data-verified-badge="pererinha"
        data-verified-animated="true"
      >
        <svg
          aria-hidden="true"
          width={px}
          height={px}
          viewBox="-1 -1 26 26"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
          className="hikari-verified-pererinha-svg h-full w-full pointer-events-none select-none overflow-visible"
        >
          <defs>
            {/* Roxo ametista metálico ancorado em #A855F7 com profundidade visual */}
            <linearGradient id={gradBody} x1="12%" y1="6%" x2="88%" y2="94%">
              <stop offset="0%" stopColor="#d8b4fe" />
              <stop offset="22%" stopColor="#A855F7" />
              <stop offset="56%" stopColor="#7e22ce" />
              <stop offset="84%" stopColor="#4c1d95" />
              <stop offset="100%" stopColor="#9333ea" />
            </linearGradient>

            {/* Borda metálica prateada refinada */}
            <linearGradient id={gradRim} x1="0%" y1="0%" x2="100%" y2="100%">
              <stop offset="0%" stopColor="#f8fafc" stopOpacity="0.92" />
              <stop offset="35%" stopColor="#cbd5e1" stopOpacity="0.82" />
              <stop offset="70%" stopColor="#e9d5ff" stopOpacity="0.72" />
              <stop offset="100%" stopColor="#94a3b8" stopOpacity="0.85" />
            </linearGradient>

            {/* Chanfro interno especular */}
            <linearGradient id={gradBevel} x1="15%" y1="0%" x2="85%" y2="100%">
              <stop offset="0%" stopColor="#f8fafc" stopOpacity="0.34" />
              <stop offset="45%" stopColor="#A855F7" stopOpacity="0.08" />
              <stop offset="100%" stopColor="#2e1065" stopOpacity="0.24" />
            </linearGradient>

            {/* Reflexo prateado base sutil */}
            <linearGradient id={gradStaticGlint} x1="0%" y1="0%" x2="100%" y2="100%">
              <stop offset="0%" stopColor="#ffffff" stopOpacity="0.2" />
              <stop offset="48%" stopColor="#e2e8f0" stopOpacity="0.08" />
              <stop offset="100%" stopColor="#ffffff" stopOpacity="0" />
            </linearGradient>

            {/* Feixe prateado metálico exclusivo para o selo roxo Pererinha */}
            <linearGradient id={gradSheen} x1="0%" y1="0%" x2="100%" y2="15%">
              <stop offset="0%" stopColor="#cbd5e1" stopOpacity="0" />
              <stop offset="30%" stopColor="#e2e8f0" stopOpacity="0.24" />
              <stop offset="50%" stopColor="#ffffff" stopOpacity="0.76" />
              <stop offset="70%" stopColor="#e9d5ff" stopOpacity="0.24" />
              <stop offset="100%" stopColor="#cbd5e1" stopOpacity="0" />
            </linearGradient>

            {/* Símbolo de verificação em prata luminosa */}
            <linearGradient id={gradCheck} x1="0%" y1="0%" x2="100%" y2="100%">
              <stop offset="0%" stopColor="#ffffff" />
              <stop offset="55%" stopColor="#f1f5f9" />
              <stop offset="100%" stopColor="#e9d5ff" />
            </linearGradient>

            <mask id={maskId}>
              <path d={SEAL_PATH} fill="white" />
            </mask>
          </defs>

          {/* Extrusão 3D traseira */}
          <path
            d={SEAL_PATH}
            transform="translate(0.45, 0.78)"
            fill="#1e063b"
            opacity="0.95"
          />

          {/* Corpo metálico ametista + contorno prateado */}
          <path
            d={SEAL_PATH}
            fill={`url(#${gradBody})`}
            stroke={`url(#${gradRim})`}
            strokeWidth="0.78"
            strokeLinejoin="round"
          />

          {/* Faceta interna para profundidade de joia */}
          <path
            d={SEAL_PATH}
            transform="translate(12, 12) scale(0.84) translate(-12, -12)"
            fill={`url(#${gradBevel})`}
            stroke="#f8fafc"
            strokeOpacity="0.22"
            strokeWidth="0.45"
          />

          {/* Reflexo metálico prateado base + feixe diagonal animado exclusivo */}
          <g mask={`url(#${maskId})`} className="pointer-events-none">
            <polygon
              points="1,1 16,1 8,14 1,14"
              fill={`url(#${gradStaticGlint})`}
            />
            <g className="hikari-verified-pererinha-sheen">
              <polygon
                points="-14,-2 -2,-2 -10,26 -22,26"
                fill={`url(#${gradSheen})`}
              />
            </g>
          </g>

          {/* Recesso do check para relevo 3D */}
          <path
            d={CHECK_PATH}
            transform="translate(0, 0.45)"
            stroke="#24074a"
            strokeOpacity="0.72"
            strokeWidth="2.35"
            strokeLinecap="round"
            strokeLinejoin="round"
          />

          {/* Checkmark metálico prateado */}
          <path
            d={CHECK_PATH}
            stroke={`url(#${gradCheck})`}
            strokeWidth="2.15"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </span>
    );
  }

  // Verificado azul metálico para usuários selecionados (família visual H / ADMIN / HIKARI NEXUS)
  const gradBlueBody = `vbBlueBody-${uid}`;
  const gradBlueRim = `vbBlueRim-${uid}`;
  const gradBlueBevel = `vbBlueBevel-${uid}`;
  const gradBlueCheck = `vbBlueCheck-${uid}`;
  const gradBlueSheen = `vbBlueSheen-${uid}`;
  const blueMaskId = `vbBlueMask-${uid}`;

  return (
    <span
      className={cn("hikari-badge-slot select-none", sizeClass, className)}
      title="Perfil Verificado"
      aria-label="Perfil Verificado"
      data-verified-badge="blue"
      data-verified-animated="true"
    >
      <svg
        aria-hidden="true"
        width={px}
        height={px}
        viewBox="-1 -1 26 26"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        className="hikari-verified-blue-svg h-full w-full pointer-events-none select-none overflow-visible"
      >
        <defs>
          {/* Azul metálico com acabamento 3D */}
          <linearGradient id={gradBlueBody} x1="10%" y1="4%" x2="90%" y2="96%">
            <stop offset="0%" stopColor="#7dd3fc" />
            <stop offset="22%" stopColor="#38bdf8" />
            <stop offset="52%" stopColor="#0284c7" />
            <stop offset="82%" stopColor="#1d4ed8" />
            <stop offset="100%" stopColor="#0ea5e9" />
          </linearGradient>

          {/* Contorno metálico luminoso azul-gelo */}
          <linearGradient id={gradBlueRim} x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stopColor="#f0f9ff" stopOpacity="0.92" />
            <stop offset="38%" stopColor="#93c5fd" stopOpacity="0.82" />
            <stop offset="72%" stopColor="#38bdf8" stopOpacity="0.76" />
            <stop offset="100%" stopColor="#bae6fd" stopOpacity="0.88" />
          </linearGradient>

          {/* Chanfro interno especular */}
          <linearGradient id={gradBlueBevel} x1="15%" y1="0%" x2="85%" y2="100%">
            <stop offset="0%" stopColor="#e0f2fe" stopOpacity="0.36" />
            <stop offset="48%" stopColor="#38bdf8" stopOpacity="0.1" />
            <stop offset="100%" stopColor="#0c4a6e" stopOpacity="0.28" />
          </linearGradient>

          {/* Checkmark metálico branco-gelo */}
          <linearGradient id={gradBlueCheck} x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stopColor="#ffffff" />
            <stop offset="60%" stopColor="#f0f9ff" />
            <stop offset="100%" stopColor="#bae6fd" />
          </linearGradient>

          {/* Feixe elegante de luz azul atravessando o selo */}
          <linearGradient id={gradBlueSheen} x1="0%" y1="0%" x2="100%" y2="15%">
            <stop offset="0%" stopColor="#38bdf8" stopOpacity="0" />
            <stop offset="32%" stopColor="#7dd3fc" stopOpacity="0.32" />
            <stop offset="50%" stopColor="#f0f9ff" stopOpacity="0.86" />
            <stop offset="68%" stopColor="#38bdf8" stopOpacity="0.32" />
            <stop offset="100%" stopColor="#0ea5e9" stopOpacity="0" />
          </linearGradient>

          <mask id={blueMaskId}>
            <path d={SEAL_PATH} fill="white" />
          </mask>
        </defs>

        {/* Extrusão 3D traseira */}
        <path
          d={SEAL_PATH}
          transform="translate(0.45, 0.78)"
          fill="#082f49"
          opacity="0.96"
        />

        {/* Corpo metálico azul + contorno luminoso */}
        <path
          d={SEAL_PATH}
          fill={`url(#${gradBlueBody})`}
          stroke={`url(#${gradBlueRim})`}
          strokeWidth="0.78"
          strokeLinejoin="round"
        />

        {/* Faceta interna para profundidade 3D */}
        <path
          d={SEAL_PATH}
          transform="translate(12, 12) scale(0.84) translate(-12, -12)"
          fill={`url(#${gradBlueBevel})`}
          stroke="#e0f2fe"
          strokeOpacity="0.26"
          strokeWidth="0.45"
        />

        {/* Reflexo animado discreto de luz azul atravessando o selo */}
        <g mask={`url(#${blueMaskId})`} className="pointer-events-none">
          <g className="hikari-verified-blue-sheen">
            <polygon
              points="-14,-2 -2,-2 -10,26 -22,26"
              fill={`url(#${gradBlueSheen})`}
            />
          </g>
        </g>

        {/* Recesso do check para relevo 3D */}
        <path
          d={CHECK_PATH}
          transform="translate(0, 0.45)"
          stroke="#072540"
          strokeOpacity="0.75"
          strokeWidth="2.35"
          strokeLinecap="round"
          strokeLinejoin="round"
        />

        {/* Checkmark metálico */}
        <path
          d={CHECK_PATH}
          stroke={`url(#${gradBlueCheck})`}
          strokeWidth="2.15"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </span>
  );
});

VerifiedBadge.displayName = "VerifiedBadge";

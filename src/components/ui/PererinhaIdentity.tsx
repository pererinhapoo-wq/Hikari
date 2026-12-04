import { memo, useId } from "react";
import { isPererinhaUser } from "@/lib/identity/pererinha";
import { cn } from "@/lib/utils";

export type PererinhaIdentitySize = "xs" | "sm" | "md" | "lg";

export interface PererinhaIdentityProps {
  size?: PererinhaIdentitySize;
  inline?: boolean;
  className?: string;
  showTitle?: boolean;
  animated?: boolean;
}

const CROWN_SIZE_CLASSES: Record<PererinhaIdentitySize, string> = {
  xs: "h-[6.5px] sm:h-[7px] mb-[0.5px]",
  sm: "h-[8px] sm:h-[8.5px] mb-[1px]",
  md: "h-[9.5px] sm:h-[10.5px] mb-[1.5px]",
  lg: "h-[13px] sm:h-[15.5px] lg:h-[17px] mb-[2px]",
};

export const PERERINHA_WORDMARK_LINE_CLASSES: Record<PererinhaIdentitySize, string> = {
  xs: "h-[11px] sm:h-[11.5px]",
  sm: "h-[13px] sm:h-[14px]",
  md: "h-[15px] sm:h-[16.5px]",
  lg: "h-[21px] sm:h-[25px] lg:h-[28px]",
};

/**
 * Silhueta vetorial tipográfica exclusiva e futurista da assinatura "Pererinha".
 * Letras geométricas chanfradas a 45° com corte aberto no 'P', ponto facetado em
 * cristal ametista no 'i' e proporções robustas para máxima legibilidade mesmo em
 * tamanhos reduzidos (xs/sm).
 */
const WORDMARK_PATHS: ReadonlyArray<{
  d: string;
  evenOdd?: boolean;
}> = [
  // P — haste robusta chanfrada + bojo futurista com abertura arquitetônica
  {
    d: "M3 9.4 L5.4 7 H18.4 L21.4 10 V19.6 L18.4 22.6 H10.8 V18.2 H15.8 L16.8 17.2 V12.4 L15.8 11.4 H8.5 V33 H3 Z",
  },
  // e — superelipse chanfrada com janela interna nítida
  {
    d: "M24.5 17.2 L27.2 14.5 H36.8 L39.5 17.2 V25.3 H29.6 V28.7 H39.2 L37.2 33 H27.2 L24.5 30.3 Z M29.6 18.4 H34.8 V21.8 H29.6 Z",
    evenOdd: true,
  },
  // r — haste sólida com ombro em balanço chanfrado
  {
    d: "M42.5 16.8 L44.8 14.5 H47.6 V17.2 L50.2 14.5 H55.6 L54.0 19.2 H49.6 L47.6 21.2 V33 H42.5 Z",
  },
  // e
  {
    d: "M58.0 17.2 L60.7 14.5 H70.3 L73.0 17.2 V25.3 H63.1 V28.7 H72.7 L70.7 33 H60.7 L58.0 30.3 Z M63.1 18.4 H68.3 V21.8 H63.1 Z",
    evenOdd: true,
  },
  // r
  {
    d: "M76.0 16.8 L78.3 14.5 H81.1 V17.2 L83.7 14.5 H89.1 L87.5 19.2 H83.1 L81.1 21.2 V33 H76.0 Z",
  },
  // i — haste vertical + cristal ametista losangular no ponto
  {
    d: "M91.8 16.8 L94.1 14.5 H97.0 V33 H91.8 Z",
  },
  {
    d: "M94.4 6.2 L97.5 9.4 L94.4 12.6 L91.3 9.4 Z",
  },
  // n — arco geométrico angular
  {
    d: "M100.8 16.8 L103.1 14.5 H105.9 V17.0 L108.4 14.5 H114.1 L116.8 17.2 V33 H111.7 V19.6 L110.7 18.6 H107.6 L105.9 20.3 V33 H100.8 Z",
  },
  // h — ascendente chanfrada com arco alinhado
  {
    d: "M120.6 9.3 L122.9 7 H125.7 V17.0 L128.2 14.5 H133.9 L136.6 17.2 V33 H131.5 V19.6 L130.5 18.6 H127.4 L125.7 20.3 V33 H120.6 Z",
  },
  // a — dois andares arquitetônicos para leitura impecável em qualquer escala
  {
    d: "M141.6 14.5 H153.3 L156.0 17.2 V33 H151.0 V30.8 L148.8 33 H142.5 L140.0 30.5 V24.0 L142.5 21.6 H151.0 V19.2 L150.0 18.3 H140.5 Z M144.8 25.0 H151.0 V28.3 L149.7 29.4 H145.6 L144.8 28.6 Z",
    evenOdd: true,
  },
];

// Silhueta consolidada da coroa arquitetônica centralizada acima da assinatura
const CROWN_SILHOUETTE_PATH =
  "M162.8 23.1 L159.8 11.4 L168.8 18.1 L173.0 7.0 L177.2 18.1 L186.2 11.4 L183.2 23.1 L182.8 27.4 C176.4 28.7 169.6 28.7 163.2 27.4 Z";

export const PererinhaIdentity = memo(function PererinhaIdentity({
  size = "lg",
  inline = false,
  className,
  showTitle = true,
  animated = false,
}: PererinhaIdentityProps) {
  const uid = useId().replace(/:/g, "");
  const gradBody = `pererinhaBody-${uid}`;
  const gradTopHighlight = `pererinhaHighlight-${uid}`;
  const gradSilverRim = `pererinhaSilverRim-${uid}`;
  const gradExtrude = `pererinhaExtrude-${uid}`;
  const gradCrownExtrude = `pererinhaCrownExtrude-${uid}`;
  const gradCrownRim = `pererinhaCrownRim-${uid}`;
  const gradCrownLeft = `pererinhaCrownL-${uid}`;
  const gradCrownRight = `pererinhaCrownR-${uid}`;
  const gradCrownCenterL = `pererinhaCrownCL-${uid}`;
  const gradCrownCenterR = `pererinhaCrownCR-${uid}`;
  const gradCrownBack = `pererinhaCrownBack-${uid}`;
  const gradCrownBand = `pererinhaCrownBand-${uid}`;
  const gradCrownSheen = `pererinhaCrownSheen-${uid}`;
  const gradGem = `pererinhaGem-${uid}`;
  const gradSheen = `pererinhaSheen-${uid}`;
  const gradUpperMaskFade = `pererinhaUpperMaskFade-${uid}`;
  const sheenMaskId = `pererinhaMask-${uid}`;
  const crownMaskId = `pererinhaCrownMask-${uid}`;
  const upperSpecMaskId = `pererinhaUpperMask-${uid}`;

  return (
    <span
      data-pererinha-identity="true"
      data-size={size}
      title={showTitle ? "Pererinha — Fundador & Administrador do Hikari" : undefined}
      className={cn(
        "relative inline-flex flex-col items-center max-w-full overflow-visible select-none bg-transparent border-none p-0 shadow-none",
        inline ? "align-middle -translate-y-[0.04em]" : "align-bottom",
        className,
      )}
    >
      {/* Camada semântica/acessível e selecionável com preservação da classe base */}
      <span className="pererinha-name-base pointer-events-none absolute inset-0 flex items-center overflow-hidden whitespace-nowrap opacity-0 select-text">
        Pererinha
      </span>

      {/* Coroa metálica dourada arquitetônica em linha superior própria, centralizada sobre o nome */}
      <span className="flex w-full items-center justify-center overflow-visible leading-none">
        <svg
          aria-hidden="true"
          width={30}
          height={25}
          viewBox="158 5 30 25"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
          data-pererinha-crown="stationary"
          data-pererinha-crown-position="top-center"
          data-pererinha-crown-palette="gold"
          className={cn(
            "block aspect-[30/25] w-auto shrink-0 overflow-visible",
            CROWN_SIZE_CLASSES[size],
            size === "lg"
              ? "drop-shadow-[0_1.5px_3px_rgba(6,2,16,0.9)]"
              : "drop-shadow-[0_1px_1.5px_rgba(6,2,16,0.88)]",
          )}
        >
          <defs>
            {/* Extrusão 3D traseira da coroa em bronze/âmbar escuro */}
            <linearGradient id={gradCrownExtrude} x1="0%" y1="0%" x2="0%" y2="100%">
              <stop offset="0%" stopColor="#5c3a08" />
              <stop offset="100%" stopColor="#1f1102" />
            </linearGradient>

            {/* Arestas douradas com filetes prateados discretos */}
            <linearGradient id={gradCrownRim} x1="0%" y1="0%" x2="100%" y2="100%">
              <stop offset="0%" stopColor="#fef9c3" stopOpacity="0.92" />
              <stop offset="34%" stopColor="#f8fafc" stopOpacity="0.82" />
              <stop offset="68%" stopColor="#fde047" stopOpacity="0.88" />
              <stop offset="100%" stopColor="#a16207" stopOpacity="0.86" />
            </linearGradient>

            {/* Facetas metálicas da coroa arquitetônica em ouro/amarelo metálico */}
            <linearGradient id={gradCrownBack} x1="50%" y1="0%" x2="50%" y2="100%">
              <stop offset="0%" stopColor="#926213" />
              <stop offset="100%" stopColor="#452704" />
            </linearGradient>

            <linearGradient id={gradCrownLeft} x1="0%" y1="0%" x2="100%" y2="100%">
              <stop offset="0%" stopColor="#fffbeb" />
              <stop offset="26%" stopColor="#fde047" />
              <stop offset="66%" stopColor="#d9a441" />
              <stop offset="100%" stopColor="#78490a" />
            </linearGradient>

            <linearGradient id={gradCrownRight} x1="0%" y1="0%" x2="100%" y2="100%">
              <stop offset="0%" stopColor="#eab308" />
              <stop offset="55%" stopColor="#a16207" />
              <stop offset="100%" stopColor="#5c3807" />
            </linearGradient>

            <linearGradient id={gradCrownCenterL} x1="0%" y1="0%" x2="100%" y2="100%">
              <stop offset="0%" stopColor="#ffffff" />
              <stop offset="22%" stopColor="#fef08a" />
              <stop offset="62%" stopColor="#eab308" />
              <stop offset="100%" stopColor="#854d0e" />
            </linearGradient>

            <linearGradient id={gradCrownCenterR} x1="0%" y1="0%" x2="100%" y2="100%">
              <stop offset="0%" stopColor="#facc15" />
              <stop offset="52%" stopColor="#a16207" />
              <stop offset="100%" stopColor="#4d2d05" />
            </linearGradient>

            <linearGradient id={gradCrownBand} x1="0%" y1="0%" x2="100%" y2="0%">
              <stop offset="0%" stopColor="#713f12" />
              <stop offset="26%" stopColor="#eab308" />
              <stop offset="46%" stopColor="#fef9c3" />
              <stop offset="52%" stopColor="#f8fafc" />
              <stop offset="74%" stopColor="#ca8a04" />
              <stop offset="100%" stopColor="#5c3807" />
            </linearGradient>

            {/* Reflexo metálico dourado-prateado sutil exclusivamente sobre a coroa estacionária */}
            <linearGradient id={gradCrownSheen} x1="0%" y1="0%" x2="100%" y2="20%">
              <stop offset="0%" stopColor="#ffffff" stopOpacity="0" />
              <stop offset="35%" stopColor="#fef08a" stopOpacity="0.28" />
              <stop offset="50%" stopColor="#f8fafc" stopOpacity="0.64" />
              <stop offset="65%" stopColor="#fde047" stopOpacity="0.25" />
              <stop offset="100%" stopColor="#ffffff" stopOpacity="0" />
            </linearGradient>

            {/* Cristal ametista lapidado centralizado no aro (preservado) */}
            <radialGradient id={gradGem} cx="35%" cy="30%" r="70%">
              <stop offset="0%" stopColor="#ffffff" />
              <stop offset="35%" stopColor="#e9d5ff" />
              <stop offset="75%" stopColor="#a855f7" />
              <stop offset="100%" stopColor="#4c1d95" />
            </radialGradient>

            {/* Máscara exata da coroa para reflexo especular discreto */}
            <mask id={crownMaskId}>
              <path d={CROWN_SILHOUETTE_PATH} fill="white" />
            </mask>
          </defs>

          {/* Extrusão 3D traseira dourado-âmbar */}
          <path
            d={CROWN_SILHOUETTE_PATH}
            transform="translate(1.05, 1.4)"
            fill={`url(#${gradCrownExtrude})`}
            opacity="0.96"
          />

          {/* Faceta traseira de profundidade */}
          <path
            d="M165.6 22.8 L168.4 13.4 L173.0 18.2 L177.6 13.4 L180.4 22.8 Z"
            fill={`url(#${gradCrownBack})`}
          />

          {/* Asa esquerda iluminada */}
          <path
            d="M162.8 23.4 L159.8 11.4 L168.8 18.1 L173.0 23.4 Z"
            fill={`url(#${gradCrownLeft})`}
            stroke={`url(#${gradCrownRim})`}
            strokeWidth="0.52"
            strokeLinejoin="round"
          />

          {/* Asa direita sombreada */}
          <path
            d="M183.2 23.4 L186.2 11.4 L177.2 18.1 L173.0 23.4 Z"
            fill={`url(#${gradCrownRight})`}
            stroke={`url(#${gradCrownRim})`}
            strokeWidth="0.52"
            strokeLinejoin="round"
          />

          {/* Torre central lapidada em duas inclinações */}
          <path
            d="M167.4 23.4 L173.0 7.0 V23.4 Z"
            fill={`url(#${gradCrownCenterL})`}
          />
          <path
            d="M173.0 7.0 L178.6 23.4 H173.0 Z"
            fill={`url(#${gradCrownCenterR})`}
          />

          {/* Arestas dourado-prateadas lapidadas na crista da coroa */}
          <path
            d="M159.8 11.4 L168.8 18.1 L173.0 7.0 L177.2 18.1 L186.2 11.4"
            stroke={`url(#${gradCrownRim})`}
            strokeWidth="0.62"
            strokeLinecap="round"
            strokeLinejoin="round"
          />

          {/* Aro curvado metálico da base com filete prateado */}
          <path
            d="M162.4 23.1 C169.3 24.4 176.7 24.4 183.6 23.1 L182.8 27.4 C176.4 28.7 169.6 28.7 163.2 27.4 Z"
            fill={`url(#${gradCrownBand})`}
            stroke={`url(#${gradCrownRim})`}
            strokeWidth="0.55"
            strokeLinejoin="round"
          />
          <path
            d="M163.4 27.4 C169.7 28.6 176.3 28.6 182.6 27.4"
            stroke="#452704"
            strokeWidth="0.65"
            strokeLinecap="round"
          />

          {/* Cintilação especular discreta limitada ao interior da coroa (sem movimento físico) */}
          <g mask={`url(#${crownMaskId})`} className="pointer-events-none">
            <g className={cn("pererinha-crown-sheen", animated && "pererinha-crown-sheen-active")}>
              <polygon
                points="146,5 158,5 150,30 138,30"
                fill={`url(#${gradCrownSheen})`}
              />
            </g>
          </g>

          {/* Cristal ametista lapidado centralizado no aro (preservado) */}
          <path
            d="M173.0 24.1 L174.5 25.5 L173.0 26.9 L171.5 25.5 Z"
            fill={`url(#${gradGem})`}
            stroke="#e2e8f0"
            strokeOpacity="0.8"
            strokeWidth="0.35"
          />
        </svg>
      </span>

      {/* Assinatura tipográfica 3D metálica em violeta profundo na linha exata do nome */}
      <span
        data-pererinha-wordmark="true"
        className="flex items-center overflow-visible leading-none"
      >
        <svg
          aria-hidden="true"
          width={157}
          height={31.5}
          viewBox="1 5.5 157 31.5"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
          className={cn(
            "block aspect-[157/31.5] w-auto max-w-full shrink-0 overflow-visible",
            PERERINHA_WORDMARK_LINE_CLASSES[size],
            size === "lg"
              ? "drop-shadow-[0_2px_4px_rgba(6,2,16,0.92)] drop-shadow-[0_0_6px_rgba(126,34,206,0.26)]"
              : "drop-shadow-[0_1px_2px_rgba(6,2,16,0.9)] drop-shadow-[0_0_3px_rgba(126,34,206,0.2)]",
          )}
        >
          <defs>
            {/* Corpo principal em violeta metálico profundo */}
            <linearGradient id={gradBody} x1="0%" y1="0%" x2="8%" y2="100%">
              <stop offset="0%" stopColor="#9333ea" />
              <stop offset="22%" stopColor="#7e22ce" />
              <stop offset="52%" stopColor="#4c1d95" />
              <stop offset="80%" stopColor="#2e1065" />
              <stop offset="100%" stopColor="#6b21a8" />
            </linearGradient>

            {/* Reflexo chanfrado suave em ametista */}
            <linearGradient id={gradTopHighlight} x1="0%" y1="0%" x2="0%" y2="100%">
              <stop offset="0%" stopColor="#e9d5ff" stopOpacity="0.42" />
              <stop offset="36%" stopColor="#c084fc" stopOpacity="0.24" />
              <stop offset="100%" stopColor="#581c87" stopOpacity="0" />
            </linearGradient>

            {/* Transição suave para a máscara do chanfro superior sem corte rígido */}
            <linearGradient id={gradUpperMaskFade} x1="0%" y1="0%" x2="0%" y2="100%">
              <stop offset="0%" stopColor="#ffffff" stopOpacity="1" />
              <stop offset="55%" stopColor="#ffffff" stopOpacity="0.65" />
              <stop offset="100%" stopColor="#ffffff" stopOpacity="0" />
            </linearGradient>

            {/* Borda metálica prateada discreta das letras */}
            <linearGradient id={gradSilverRim} x1="0%" y1="0%" x2="100%" y2="100%">
              <stop offset="0%" stopColor="#cbd5e1" stopOpacity="0.78" />
              <stop offset="35%" stopColor="#94a3b8" stopOpacity="0.64" />
              <stop offset="70%" stopColor="#d8b4fe" stopOpacity="0.62" />
              <stop offset="100%" stopColor="#e2e8f0" stopOpacity="0.76" />
            </linearGradient>

            {/* Extrusão 3D traseira das letras em violeta-obsidiana */}
            <linearGradient id={gradExtrude} x1="0%" y1="0%" x2="0%" y2="100%">
              <stop offset="0%" stopColor="#24074a" />
              <stop offset="100%" stopColor="#090214" />
            </linearGradient>

            {/* Varredura original de reflexo metálico prateado/ametista atravessando as letras */}
            <linearGradient id={gradSheen} x1="0%" y1="0%" x2="100%" y2="20%">
              <stop offset="0%" stopColor="#ffffff" stopOpacity="0" />
              <stop offset="36%" stopColor="#e9d5ff" stopOpacity="0.22" />
              <stop offset="50%" stopColor="#f8fafc" stopOpacity="0.68" />
              <stop offset="64%" stopColor="#c084fc" stopOpacity="0.24" />
              <stop offset="100%" stopColor="#ffffff" stopOpacity="0" />
            </linearGradient>

            {/* Máscara para brilho superior suave apenas no topo das letras */}
            <mask id={upperSpecMaskId}>
              <rect x="0" y="5" width="160" height="19" fill={`url(#${gradUpperMaskFade})`} />
            </mask>

            {/* Máscara exata das letras da assinatura para animar o reflexo metálico */}
            <mask id={sheenMaskId}>
              <g fill="white">
                {WORDMARK_PATHS.map((p, idx) => (
                  <path
                    key={idx}
                    d={p.d}
                    fillRule={p.evenOdd ? "evenodd" : undefined}
                  />
                ))}
              </g>
            </mask>
          </defs>

          {/* 1. Extrusão tridimensional profunda das letras */}
          <g transform="translate(1.25, 1.65)" fill={`url(#${gradExtrude})`} opacity="0.98">
            {WORDMARK_PATHS.map((p, idx) => (
              <path
                key={idx}
                d={p.d}
                fillRule={p.evenOdd ? "evenodd" : undefined}
              />
            ))}
          </g>

          {/* 2. Borda prateada metálica sutil + corpo principal em violeta profundo */}
          <g
            fill={`url(#${gradBody})`}
            stroke={`url(#${gradSilverRim})`}
            strokeWidth="0.68"
            strokeLinejoin="round"
          >
            {WORDMARK_PATHS.map((p, idx) => (
              <path
                key={idx}
                d={p.d}
                fillRule={p.evenOdd ? "evenodd" : undefined}
              />
            ))}
          </g>

          {/* 3. Chanfro superior especular suave em ametista para profundidade metálica */}
          <g
            mask={`url(#${upperSpecMaskId})`}
            fill={`url(#${gradTopHighlight})`}
            opacity="0.62"
          >
            {WORDMARK_PATHS.map((p, idx) => (
              <path
                key={idx}
                d={p.d}
                fillRule={p.evenOdd ? "evenodd" : undefined}
              />
            ))}
          </g>

          {/* 4. Reflexo metálico animado original atravessando as letras */}
          <g mask={`url(#${sheenMaskId})`} className="pointer-events-none">
            <g className={cn("pererinha-svg-sheen", animated && "pererinha-svg-sheen-active")}>
              <polygon
                points="0,0 52,0 32,38 -20,38"
                fill={`url(#${gradSheen})`}
              />
            </g>
          </g>
        </svg>
      </span>
    </span>
  );
});

PererinhaIdentity.displayName = "PererinhaIdentity";

export interface UserIdentityNameProps {
  userId?: string | null;
  fallbackName: string;
  size?: PererinhaIdentitySize;
  inline?: boolean;
  className?: string;
  fallbackClassName?: string;
}

export const UserIdentityName = memo(function UserIdentityName({
  userId,
  fallbackName,
  size = "sm",
  inline = false,
  className,
  fallbackClassName,
}: UserIdentityNameProps) {
  if (isPererinhaUser(userId)) {
    return (
      <PererinhaIdentity size={size} inline={inline} className={className} />
    );
  }

  return <span className={fallbackClassName}>{fallbackName}</span>;
});

UserIdentityName.displayName = "UserIdentityName";

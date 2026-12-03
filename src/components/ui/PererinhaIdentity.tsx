import { memo, useId } from "react";
import { isPererinhaUser } from "@/lib/identity/pererinha";
import { cn } from "@/lib/utils";

export type PererinhaIdentitySize = "xs" | "sm" | "md" | "lg";

export interface PererinhaIdentityProps {
  size?: PererinhaIdentitySize;
  inline?: boolean;
  className?: string;
  showTitle?: boolean;
}

const SIZE_CLASSES: Record<PererinhaIdentitySize, string> = {
  xs: "h-[14px] sm:h-[15px]",
  sm: "h-[17px] sm:h-[18px]",
  md: "h-[20px] sm:h-[22px]",
  lg: "h-[28px] sm:h-[34px] lg:h-[38px]",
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

// Silhueta consolidada da coroa arquitetônica integrada ao final da assinatura
const CROWN_SILHOUETTE_PATH =
  "M162.8 23.1 L159.8 11.4 L168.8 18.1 L173.0 7.0 L177.2 18.1 L186.2 11.4 L183.2 23.1 L182.8 27.4 C176.4 28.7 169.6 28.7 163.2 27.4 Z";

export const PererinhaIdentity = memo(function PererinhaIdentity({
  size = "lg",
  inline = false,
  className,
  showTitle = true,
}: PererinhaIdentityProps) {
  const uid = useId().replace(/:/g, "");
  const gradBody = `pererinhaBody-${uid}`;
  const gradTopHighlight = `pererinhaHighlight-${uid}`;
  const gradBaseSilverRim = `pererinhaBaseSilverRim-${uid}`;
  const gradSilverRim = `pererinhaSilverRim-${uid}`;
  const gradExtrude = `pererinhaExtrude-${uid}`;
  const gradCrownLeft = `pererinhaCrownL-${uid}`;
  const gradCrownRight = `pererinhaCrownR-${uid}`;
  const gradCrownCenterL = `pererinhaCrownCL-${uid}`;
  const gradCrownCenterR = `pererinhaCrownCR-${uid}`;
  const gradCrownBack = `pererinhaCrownBack-${uid}`;
  const gradCrownBand = `pererinhaCrownBand-${uid}`;
  const gradGem = `pererinhaGem-${uid}`;
  const gradFacetLuster = `pererinhaFacetLuster-${uid}`;
  const gradFacetCounter = `pererinhaFacetCounter-${uid}`;
  const gradUpperMaskFade = `pererinhaUpperMaskFade-${uid}`;
  const lusterMaskId = `pererinhaMask-${uid}`;
  const upperSpecMaskId = `pererinhaUpperMask-${uid}`;

  return (
    <span
      data-pererinha-identity="true"
      data-size={size}
      title={showTitle ? "Pererinha — Fundador & Administrador do Hikari" : undefined}
      className={cn(
        "relative inline-flex items-center max-w-full overflow-visible select-none bg-transparent border-none p-0 shadow-none",
        inline ? "align-middle -translate-y-[0.04em]" : "align-middle",
        className,
      )}
    >
      {/* Camada semântica/acessível e selecionável com preservação da classe base */}
      <span className="pererinha-name-base pointer-events-none absolute inset-0 flex items-center overflow-hidden whitespace-nowrap opacity-0 select-text">
        Pererinha
      </span>

      {/* Assinatura tipográfica 3D metálica em violeta profundo, bordas prateadas e coroa arquitetônica integrada */}
      <svg
        aria-hidden="true"
        width={190}
        height={38}
        viewBox="0 0 190 38"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        className={cn(
          "block aspect-[190/38] w-auto max-w-full shrink-0 overflow-visible",
          SIZE_CLASSES[size],
          size === "lg"
            ? "drop-shadow-[0_2px_4px_rgba(6,2,16,0.92)] drop-shadow-[0_0_5px_rgba(126,34,206,0.24)]"
            : "drop-shadow-[0_1px_2px_rgba(6,2,16,0.9)] drop-shadow-[0_0_3px_rgba(126,34,206,0.18)]",
        )}
      >
        <defs>
          {/* Corpo principal em violeta metálico profundo com contraste esculpido (nunca branco lavado) */}
          <linearGradient id={gradBody} x1="0%" y1="0%" x2="8%" y2="100%">
            <stop offset="0%" stopColor="#9333ea" />
            <stop offset="22%" stopColor="#7e22ce" />
            <stop offset="52%" stopColor="#4c1d95" />
            <stop offset="80%" stopColor="#2e1065" />
            <stop offset="100%" stopColor="#6b21a8" />
          </linearGradient>

          {/* Reflexo chanfrado suave em ametista (mantém o corpo violeta profundo visível) */}
          <linearGradient id={gradTopHighlight} x1="0%" y1="0%" x2="0%" y2="100%">
            <stop offset="0%" stopColor="#e9d5ff" stopOpacity="0.46" />
            <stop offset="36%" stopColor="#c084fc" stopOpacity="0.28" />
            <stop offset="100%" stopColor="#581c87" stopOpacity="0" />
          </linearGradient>

          {/* Transição suave para a máscara do chanfro superior sem corte rígido */}
          <linearGradient id={gradUpperMaskFade} x1="0%" y1="0%" x2="0%" y2="100%">
            <stop offset="0%" stopColor="#ffffff" stopOpacity="1" />
            <stop offset="55%" stopColor="#ffffff" stopOpacity="0.65" />
            <stop offset="100%" stopColor="#ffffff" stopOpacity="0" />
          </linearGradient>

          {/* Iluminação metálica primária nas facetas (ametista intenso + brilho prateado inclinado) */}
          <linearGradient id={gradFacetLuster} x1="0%" y1="0%" x2="100%" y2="85%">
            <stop offset="0%" stopColor="#f1f5f9" stopOpacity="0.88" />
            <stop offset="22%" stopColor="#c084fc" stopOpacity="0.82" />
            <stop offset="48%" stopColor="#7e22ce" stopOpacity="0.32" />
            <stop offset="76%" stopColor="#e9d5ff" stopOpacity="0.68" />
            <stop offset="100%" stopColor="#a855f7" stopOpacity="0.18" />
          </linearGradient>

          {/* Iluminação metálica complementar em contrafase para alternância perceptível de facetas */}
          <linearGradient id={gradFacetCounter} x1="100%" y1="100%" x2="0%" y2="0%">
            <stop offset="0%" stopColor="#e9d5ff" stopOpacity="0.72" />
            <stop offset="34%" stopColor="#a855f7" stopOpacity="0.78" />
            <stop offset="68%" stopColor="#4c1d95" stopOpacity="0.18" />
            <stop offset="100%" stopColor="#cbd5e1" stopOpacity="0.48" />
          </linearGradient>

          {/* Borda base discreta em prata escovada para recorte nítido */}
          <linearGradient id={gradBaseSilverRim} x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stopColor="#cbd5e1" stopOpacity="0.66" />
            <stop offset="50%" stopColor="#64748b" stopOpacity="0.54" />
            <stop offset="100%" stopColor="#94a3b8" stopOpacity="0.66" />
          </linearGradient>

          {/* Borda metálica prateada especular (animada para captura de luz nas arestas) */}
          <linearGradient id={gradSilverRim} x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stopColor="#f8fafc" stopOpacity="0.96" />
            <stop offset="32%" stopColor="#cbd5e1" stopOpacity="0.82" />
            <stop offset="68%" stopColor="#d8b4fe" stopOpacity="0.78" />
            <stop offset="100%" stopColor="#f1f5f9" stopOpacity="0.92" />
          </linearGradient>

          {/* Extrusão 3D traseira em violeta-obsidiana */}
          <linearGradient id={gradExtrude} x1="0%" y1="0%" x2="0%" y2="100%">
            <stop offset="0%" stopColor="#24074a" />
            <stop offset="100%" stopColor="#090214" />
          </linearGradient>

          {/* Facetas metálicas da coroa arquitetônica (100% roxo/violeta/ametista/prata) */}
          <linearGradient id={gradCrownBack} x1="50%" y1="0%" x2="50%" y2="100%">
            <stop offset="0%" stopColor="#4c1d95" />
            <stop offset="100%" stopColor="#1e063b" />
          </linearGradient>

          <linearGradient id={gradCrownLeft} x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stopColor="#f1f5f9" />
            <stop offset="24%" stopColor="#c084fc" />
            <stop offset="68%" stopColor="#7e22ce" />
            <stop offset="100%" stopColor="#3b0764" />
          </linearGradient>

          <linearGradient id={gradCrownRight} x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stopColor="#9333ea" />
            <stop offset="55%" stopColor="#581c87" />
            <stop offset="100%" stopColor="#2e1065" />
          </linearGradient>

          <linearGradient id={gradCrownCenterL} x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stopColor="#f8fafc" />
            <stop offset="22%" stopColor="#e9d5ff" />
            <stop offset="62%" stopColor="#9333ea" />
            <stop offset="100%" stopColor="#4c1d95" />
          </linearGradient>

          <linearGradient id={gradCrownCenterR} x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stopColor="#a855f7" />
            <stop offset="52%" stopColor="#581c87" />
            <stop offset="100%" stopColor="#24074a" />
          </linearGradient>

          <linearGradient id={gradCrownBand} x1="0%" y1="0%" x2="100%" y2="0%">
            <stop offset="0%" stopColor="#3b0764" />
            <stop offset="28%" stopColor="#9333ea" />
            <stop offset="50%" stopColor="#e2e8f0" />
            <stop offset="72%" stopColor="#7e22ce" />
            <stop offset="100%" stopColor="#3b0764" />
          </linearGradient>

          <radialGradient id={gradGem} cx="35%" cy="30%" r="70%">
            <stop offset="0%" stopColor="#ffffff" />
            <stop offset="35%" stopColor="#e9d5ff" />
            <stop offset="75%" stopColor="#a855f7" />
            <stop offset="100%" stopColor="#4c1d95" />
          </radialGradient>

          {/* Máscara para brilho superior suave apenas no topo das letras */}
          <mask id={upperSpecMaskId}>
            <rect x="0" y="5" width="160" height="19" fill={`url(#${gradUpperMaskFade})`} />
          </mask>

          {/* Máscara exata das letras para iluminação metálica interna sem atravessamento */}
          <mask id={lusterMaskId}>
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

        {/* 1. Extrusão tridimensional profunda (sombra sólida deslocada) */}
        <g transform="translate(1.25, 1.65)" fill={`url(#${gradExtrude})`} opacity="0.98">
          {WORDMARK_PATHS.map((p, idx) => (
            <path
              key={idx}
              d={p.d}
              fillRule={p.evenOdd ? "evenodd" : undefined}
            />
          ))}
          <path d={CROWN_SILHOUETTE_PATH} />
        </g>

        {/* 2. Borda prateada discreta + corpo principal em violeta metálico profundo */}
        <g
          fill={`url(#${gradBody})`}
          stroke={`url(#${gradBaseSilverRim})`}
          strokeWidth="0.65"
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

        {/* 3. Chanfro superior especular suave em ametista */}
        <g
          mask={`url(#${upperSpecMaskId})`}
          fill={`url(#${gradTopHighlight})`}
          opacity="0.64"
        >
          {WORDMARK_PATHS.map((p, idx) => (
            <path
              key={idx}
              d={p.d}
              fillRule={p.evenOdd ? "evenodd" : undefined}
            />
          ))}
        </g>

        {/* 4. Modulação metálica contínua em contrafase nas facetas + brilho nas arestas prateadas */}
        <g mask={`url(#${lusterMaskId})`} className="pointer-events-none">
          <g className="pererinha-metallic-luster">
            <rect
              x="0"
              y="5"
              width="160"
              height="30"
              fill={`url(#${gradFacetLuster})`}
            />
          </g>
          <g className="pererinha-metallic-luster-counter">
            <rect
              x="0"
              y="5"
              width="160"
              height="30"
              fill={`url(#${gradFacetCounter})`}
            />
          </g>
          <g
            className="pererinha-edge-rim-luster"
            fill="none"
            stroke={`url(#${gradSilverRim})`}
            strokeWidth="0.72"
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
        </g>

        {/* 5. Cintilação cristalina discreta em vértices prateado/ametista estacionários */}
        <g className="pointer-events-none">
          <path
            d="M5.4 4.1 L6.2 6.2 L8.3 7.0 L6.2 7.8 L5.4 9.9 L4.6 7.8 L2.5 7.0 L4.6 6.2 Z"
            fill="#f8fafc"
            className="pererinha-crystal-glint-a"
          />
          <path
            d="M94.4 3.2 L95.2 5.4 L97.4 6.2 L95.2 7.0 L94.4 9.2 L93.6 7.0 L91.4 6.2 L93.6 5.4 Z"
            fill="#e9d5ff"
            className="pererinha-crystal-glint-b"
          />
        </g>

        {/* 6. Coroa metálica roxa arquitetônica integrada ao final da assinatura (100% estacionária) */}
        <g data-pererinha-crown="stationary">
          {/* Faceta traseira de profundidade */}
          <path
            d="M165.6 22.8 L168.4 13.4 L173.0 18.2 L177.6 13.4 L180.4 22.8 Z"
            fill={`url(#${gradCrownBack})`}
          />

          {/* Asa esquerda iluminada */}
          <path
            d="M162.8 23.4 L159.8 11.4 L168.8 18.1 L173.0 23.4 Z"
            fill={`url(#${gradCrownLeft})`}
            stroke={`url(#${gradSilverRim})`}
            strokeWidth="0.52"
            strokeLinejoin="round"
          />

          {/* Asa direita sombreada */}
          <path
            d="M183.2 23.4 L186.2 11.4 L177.2 18.1 L173.0 23.4 Z"
            fill={`url(#${gradCrownRight})`}
            stroke={`url(#${gradSilverRim})`}
            strokeWidth="0.52"
            strokeLinejoin="round"
          />

          {/* Torre central lapidada em duas inclinações (prata/ametista à esquerda, violeta profundo à direita) */}
          <path
            d="M167.4 23.4 L173.0 7.0 V23.4 Z"
            fill={`url(#${gradCrownCenterL})`}
          />
          <path
            d="M173.0 7.0 L178.6 23.4 H173.0 Z"
            fill={`url(#${gradCrownCenterR})`}
          />

          {/* Arestas prateadas lapidadas na crista da coroa */}
          <path
            d="M159.8 11.4 L168.8 18.1 L173.0 7.0 L177.2 18.1 L186.2 11.4"
            stroke={`url(#${gradSilverRim})`}
            strokeWidth="0.62"
            strokeLinecap="round"
            strokeLinejoin="round"
          />

          {/* Aro curvado metálico da base com filete prateado */}
          <path
            d="M162.4 23.1 C169.3 24.4 176.7 24.4 183.6 23.1 L182.8 27.4 C176.4 28.7 169.6 28.7 163.2 27.4 Z"
            fill={`url(#${gradCrownBand})`}
            stroke={`url(#${gradSilverRim})`}
            strokeWidth="0.55"
            strokeLinejoin="round"
          />
          <path
            d="M163.4 27.4 C169.7 28.6 176.3 28.6 182.6 27.4"
            stroke="#1e063b"
            strokeWidth="0.65"
            strokeLinecap="round"
          />

          {/* Cristal ametista lapidado centralizado no aro */}
          <path
            d="M173.0 24.1 L174.5 25.5 L173.0 26.9 L171.5 25.5 Z"
            fill={`url(#${gradGem})`}
            stroke="#e2e8f0"
            strokeOpacity="0.8"
            strokeWidth="0.35"
          />
        </g>
      </svg>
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

import type { SlimAnime } from "@/lib/types";

export interface AnimeLogoConfig {
  src: string;
  alt: string;
  sizeClasses: string;
  aspectRatioHint: "wide" | "tall" | "balanced";
  width?: number;
  height?: number;
  webpSrcSet?: string;
  sizes?: string;
}

/**
 * Mapeamento e resolução de logotipos oficiais autênticos dos animes para o banner principal.
 * Todos os logos preservam transparência, proporções e cores originais.
 * Caso nenhum logo adequado seja encontrado, retorna null para ativar o fallback tipográfico.
 */
const LOGO_DEFINITIONS: Record<
  string,
  {
    src: string;
    alt: string;
    sizeClasses: string;
    aspectRatioHint: "wide" | "tall" | "balanced";
    width: number;
    height: number;
    webpSrcSet?: string;
    sizes?: string;
    aniListIds: number[];
    malIds: number[];
    titlePatterns: RegExp[];
  }
> = {
  bleach: {
    src: "/assets/anime-logos/bleach.webp",
    alt: "BLEACH",
    sizeClasses:
      "h-12 sm:h-15 md:h-18 w-auto max-w-[230px] sm:max-w-[290px] md:max-w-[350px]",
    aspectRatioHint: "balanced",
    width: 658,
    height: 144,
    webpSrcSet:
      "/assets/anime-logos/bleach-sm.webp 428w, /assets/anime-logos/bleach.webp 658w",
    sizes: "(min-width: 768px) 329px, (min-width: 640px) 274px, 219px",
    aniListIds: [269, 185874, 159322, 144665, 114444],
    malIds: [269, 41467, 56784, 60636],
    titlePatterns: [/\bbleach\b/i],
  },
  "one-piece": {
    src: "/assets/anime-logos/one-piece.webp",
    alt: "ONE PIECE",
    sizeClasses:
      "h-14 sm:h-18 md:h-22 w-auto max-w-[260px] sm:max-w-[340px] md:max-w-[420px]",
    aspectRatioHint: "wide",
    width: 514,
    height: 176,
    webpSrcSet:
      "/assets/anime-logos/one-piece-sm.webp 319w, /assets/anime-logos/one-piece.webp 514w",
    sizes: "(min-width: 768px) 257px, (min-width: 640px) 210px, 164px",
    aniListIds: [21, 171630, 459, 19123],
    malIds: [21, 57557, 459, 19123],
    titlePatterns: [/\bone\s*piece\b/i],
  },
  "attack-on-titan": {
    src: "/assets/anime-logos/attack-on-titan.svg",
    alt: "Shingeki no Kyojin / Attack on Titan",
    sizeClasses:
      "h-13 sm:h-17 md:h-20 w-auto max-w-[250px] sm:max-w-[320px] md:max-w-[390px]",
    aspectRatioHint: "wide",
    width: 718,
    height: 209,
    aniListIds: [16498, 20958, 99147, 104578, 110277, 145064],
    malIds: [16498, 25777, 35760, 38524, 40028, 48583],
    titlePatterns: [/\battack\s+on\s+titan\b/i, /\bshingeki\s+no\s+kyojin\b/i],
  },
  "jujutsu-kaisen": {
    src: "/assets/anime-logos/jujutsu-kaisen.svg",
    alt: "Jujutsu Kaisen",
    sizeClasses:
      "h-16 sm:h-20 md:h-24 w-auto max-w-[190px] sm:max-w-[240px] md:max-w-[280px]",
    aspectRatioHint: "tall",
    width: 654,
    height: 236,
    aniListIds: [113415, 145064, 169052],
    malIds: [40748, 51009, 56064],
    titlePatterns: [/\bjujutsu\s+kaisen\b/i],
  },
  "demon-slayer": {
    src: "/assets/anime-logos/demon-slayer.svg",
    alt: "Kimetsu no Yaiba / Demon Slayer",
    sizeClasses:
      "h-16 sm:h-20 md:h-24 w-auto max-w-[200px] sm:max-w-[250px] md:max-w-[290px]",
    aspectRatioHint: "tall",
    width: 1038,
    height: 852,
    aniListIds: [101922, 129874, 145139, 166240],
    malIds: [38000, 47778, 51019, 55701],
    titlePatterns: [/\bkimetsu\s+no\s+yaiba\b/i, /\bdemon\s+slayer\b/i],
  },
  "black-clover": {
    src: "/assets/anime-logos/black-clover.webp",
    alt: "Black Clover",
    sizeClasses:
      "h-13 sm:h-16 md:h-20 w-auto max-w-[240px] sm:max-w-[310px] md:max-w-[370px]",
    aspectRatioHint: "wide",
    width: 451,
    height: 160,
    webpSrcSet:
      "/assets/anime-logos/black-clover-sm.webp 286w, /assets/anime-logos/black-clover.webp 451w",
    sizes: "(min-width: 768px) 225px, (min-width: 640px) 180px, 147px",
    aniListIds: [97940, 157252, 195604],
    malIds: [34572, 48849],
    titlePatterns: [/\bblack\s+clover\b/i, /ブラッククローバー/],
  },
  "cyberpunk-edgerunners": {
    src: "/assets/anime-logos/cyberpunk-edgerunners.webp",
    alt: "Cyberpunk: Edgerunners",
    sizeClasses:
      "h-11 sm:h-14 md:h-17 w-auto max-w-[270px] sm:max-w-[350px] md:max-w-[430px]",
    aspectRatioHint: "wide",
    width: 554,
    height: 136,
    webpSrcSet:
      "/assets/anime-logos/cyberpunk-edgerunners-sm.webp 349w, /assets/anime-logos/cyberpunk-edgerunners.webp 554w",
    sizes: "(min-width: 768px) 277px, (min-width: 640px) 228px, 179px",
    aniListIds: [120516, 195539],
    malIds: [42364, 61990],
    titlePatterns: [/\bcyberpunk\b.*\bedgerunners\b/i],
  },
  "solo-leveling": {
    src: "/assets/anime-logos/solo-leveling.svg",
    alt: "Solo Leveling",
    sizeClasses:
      "h-12 sm:h-15 md:h-18 w-auto max-w-[250px] sm:max-w-[320px] md:max-w-[390px]",
    aspectRatioHint: "wide",
    width: 400,
    height: 262,
    aniListIds: [151807, 175841],
    malIds: [52299, 58567],
    titlePatterns: [/\bsolo\s+leveling\b/i, /\bore\s+dake\s+level\s+up\b/i],
  },
  "frieren": {
    src: "/assets/anime-logos/frieren.webp",
    alt: "Sousou no Frieren",
    sizeClasses:
      "h-14 sm:h-17 md:h-21 w-auto max-w-[230px] sm:max-w-[290px] md:max-w-[350px]",
    aspectRatioHint: "balanced",
    width: 394,
    height: 168,
    webpSrcSet:
      "/assets/anime-logos/frieren-sm.webp 256w, /assets/anime-logos/frieren.webp 394w",
    sizes: "(min-width: 768px) 197px, (min-width: 640px) 159px, 131px",
    aniListIds: [154587],
    malIds: [52991],
    titlePatterns: [/\bfrieren\b/i, /\bsousou\s+no\s+frieren\b/i],
  },
  "death-note": {
    src: "/assets/anime-logos/death-note.svg",
    alt: "DEATH NOTE",
    sizeClasses:
      "h-12 sm:h-15 md:h-18 w-auto max-w-[240px] sm:max-w-[300px] md:max-w-[360px]",
    aspectRatioHint: "wide",
    width: 800,
    height: 170,
    aniListIds: [1535],
    malIds: [1535],
    titlePatterns: [/\bdeath\s+note\b/i],
  },
  "my-hero-academia": {
    src: "/assets/anime-logos/my-hero-academia.webp",
    alt: "My Hero Academia",
    sizeClasses:
      "h-14 sm:h-18 md:h-22 w-auto max-w-[220px] sm:max-w-[280px] md:max-w-[340px]",
    aspectRatioHint: "balanced",
    width: 435,
    height: 176,
    webpSrcSet:
      "/assets/anime-logos/my-hero-academia-sm.webp 270w, /assets/anime-logos/my-hero-academia.webp 435w",
    sizes: "(min-width: 768px) 217px, (min-width: 640px) 178px, 138px",
    aniListIds: [21459, 98659, 100166, 114440, 131881, 158569, 178229],
    malIds: [31964, 35247, 36456, 38408, 41587, 49918, 54789],
    titlePatterns: [/\bmy\s+hero\s+academia\b/i, /\bboku\s+no\s+hero\s+academia\b/i],
  },
  naruto: {
    src: "/assets/anime-logos/naruto-shippuden.svg",
    alt: "Naruto Shippuden",
    sizeClasses:
      "h-13 sm:h-16 md:h-20 w-auto max-w-[230px] sm:max-w-[290px] md:max-w-[350px]",
    aspectRatioHint: "balanced",
    width: 871,
    height: 452,
    aniListIds: [20, 1735],
    malIds: [20, 1735],
    titlePatterns: [/\bnaruto\b/i],
  },
  "dragon-ball-super": {
    src: "/assets/anime-logos/dragon-ball-super.webp",
    alt: "Dragon Ball Super: Beerus",
    sizeClasses:
      "h-14 sm:h-18 md:h-22 w-auto max-w-[270px] sm:max-w-[350px] md:max-w-[430px]",
    aspectRatioHint: "wide",
    width: 384,
    height: 176,
    webpSrcSet:
      "/assets/anime-logos/dragon-ball-super-sm.webp 238w, /assets/anime-logos/dragon-ball-super.webp 384w",
    sizes: "(min-width: 768px) 192px, (min-width: 640px) 157px, 122px",
    aniListIds: [206814, 21175, 133898, 101302, 206812],
    malIds: [63367, 30694, 48903, 36946, 63368],
    titlePatterns: [
      /\bdragon\s*ball\s*super\b/i,
      /ドラゴンボール超/,
    ],
  },
  "dragon-ball": {
    src: "/assets/anime-logos/dragon-ball-z.svg",
    alt: "Dragon Ball Z",
    sizeClasses:
      "h-13 sm:h-16 md:h-20 w-auto max-w-[240px] sm:max-w-[300px] md:max-w-[360px]",
    aspectRatioHint: "wide",
    width: 1000,
    height: 255,
    aniListIds: [813, 223],
    malIds: [813, 223],
    titlePatterns: [/\bdragon\s*ball\b/i],
  },
  "fullmetal-alchemist": {
    src: "/assets/anime-logos/fullmetal-alchemist.svg",
    alt: "Fullmetal Alchemist",
    sizeClasses:
      "h-13 sm:h-16 md:h-20 w-auto max-w-[240px] sm:max-w-[310px] md:max-w-[370px]",
    aspectRatioHint: "wide",
    width: 720,
    height: 227,
    aniListIds: [5114, 121],
    malIds: [5114, 121],
    titlePatterns: [/\bfullmetal\s+alchemist\b/i, /\bhagane\s+no\s+renkinjutsushi\b/i],
  },
  "one-punch-man": {
    src: "/assets/anime-logos/one-punch-man.svg",
    alt: "One-Punch Man",
    sizeClasses:
      "h-13 sm:h-16 md:h-19 w-auto max-w-[240px] sm:max-w-[300px] md:max-w-[360px]",
    aspectRatioHint: "wide",
    width: 549,
    height: 154,
    aniListIds: [21087, 101348],
    malIds: [30276, 34134],
    titlePatterns: [/\bone[- ]?punch\s+man\b/i],
  },
  "spy-x-family": {
    src: "/assets/anime-logos/spy-x-family.svg",
    alt: "SPY×FAMILY",
    sizeClasses:
      "h-13 sm:h-16 md:h-20 w-auto max-w-[230px] sm:max-w-[290px] md:max-w-[350px]",
    aspectRatioHint: "wide",
    width: 1037,
    height: 461,
    aniListIds: [140960, 158870, 170881],
    malIds: [50273, 53887, 57790],
    titlePatterns: [/\bspy\s*[x×]?\s*family\b/i],
  },
  "steins-gate": {
    src: "/assets/anime-logos/steins-gate.svg",
    alt: "Steins;Gate",
    sizeClasses:
      "h-12 sm:h-15 md:h-18 w-auto max-w-[240px] sm:max-w-[300px] md:max-w-[360px]",
    aspectRatioHint: "wide",
    width: 740,
    height: 200,
    aniListIds: [9253, 100469],
    malIds: [9253, 30484],
    titlePatterns: [/\bsteins[;:]?\s*gate\b/i],
  },
  "steel-ball-run": {
    src: "/assets/anime-logos/steel-ball-run.webp",
    alt: "STEEL BALL RUN JoJo's Bizarre Adventure",
    sizeClasses:
      "h-14 sm:h-18 md:h-22 w-auto max-w-[270px] sm:max-w-[350px] md:max-w-[430px]",
    aspectRatioHint: "wide",
    width: 301,
    height: 176,
    webpSrcSet:
      "/assets/anime-logos/steel-ball-run-sm.webp 187w, /assets/anime-logos/steel-ball-run.webp 301w",
    sizes: "(min-width: 768px) 151px, (min-width: 640px) 123px, 96px",
    aniListIds: [210482, 190327],
    malIds: [61469],
    titlePatterns: [
      /\bsteel\s*ball\s*run\b/i,
      /ジョジョの奇妙な冒険\s*スティール・ボール・ラン/,
      /\bjojo.*steel\s*ball\s*run\b/i,
    ],
  },
  "the-apothecary-diaries": {
    src: "/assets/anime-logos/the-apothecary-diaries.webp",
    alt: "The Apothecary Diaries",
    sizeClasses:
      "h-14 sm:h-18 md:h-22 w-auto max-w-[260px] sm:max-w-[340px] md:max-w-[420px]",
    aspectRatioHint: "wide",
    width: 314,
    height: 176,
    webpSrcSet:
      "/assets/anime-logos/the-apothecary-diaries-sm.webp 195w, /assets/anime-logos/the-apothecary-diaries.webp 314w",
    sizes: "(min-width: 768px) 157px, (min-width: 640px) 128px, 100px",
    aniListIds: [161645, 176583, 195516],
    malIds: [54492, 58514, 61987],
    titlePatterns: [
      /\b(?:the\s+)?apothecary\s+diaries\b/i,
      /\bkusuriya\s+no\s+hitorigoto\b/i,
      /薬屋のひとりごと/,
    ],
  },
  "tokyo-revengers": {
    src: "/assets/anime-logos/tokyo-revengers.svg",
    alt: "Tokyo Revengers / 東京リベンジャーズ",
    sizeClasses:
      "h-12 sm:h-15 md:h-18 w-auto max-w-[250px] sm:max-w-[320px] md:max-w-[390px]",
    aspectRatioHint: "wide",
    width: 576,
    height: 125,
    aniListIds: [129201, 145139, 178083],
    malIds: [42249, 49535, 59088],
    titlePatterns: [
      /\btokyo\s+revengers\b/i,
      /\btoukyou\s+revengers\b/i,
      /東京リベンジャーズ/,
    ],
  },
};

function toAnimeLogoConfig(
  def: (typeof LOGO_DEFINITIONS)[string],
): AnimeLogoConfig {
  return {
    src: def.src,
    alt: def.alt,
    sizeClasses: def.sizeClasses,
    aspectRatioHint: def.aspectRatioHint,
    width: def.width,
    height: def.height,
    webpSrcSet: def.webpSrcSet,
    sizes: def.sizes,
  };
}

/**
 * Normaliza o título para extrair a raiz da franquia, permitindo que sequências,
 * temporadas (Season 2, Season 3, 2nd Season, Part 2, etc.) e arcos dinâmicos
 * herdem com precisão o logotipo oficial da franquia.
 */
function normalizeFranchiseTitle(title: string): string {
  if (!title) return "";
  let clean = title.trim();

  // Remove parênteses como "(TV)", "(TV 2)", "(Movie)", etc.
  clean = clean.replace(/\s*\((?:TV|Movie|OVA|ONA|Season|Part|\d+)[^)]*\)/gi, "");

  // Remove sufixos de temporada específicos em inglês e japonês
  clean = clean.replace(
    /\s*[:\-\uff5e\u301c]\s*(?:Season\b|\d+(?:st|nd|rd|th)\s+Season|Part\b|Cour\b|Stage\b|Arc\b|Hen\b|Movie\b|The\s+Final|S\d+\b|Final\s+Season|2nd\s*&\s*3rd\s*STAGE).*/gi,
    ""
  );

  clean = clean.replace(/\s+(?:Season|\bS)\s*\d+.*$/gi, "");
  clean = clean.replace(/\s+\d+(?:st|nd|rd|th)\s+Season.*$/gi, "");
  clean = clean.replace(/\s*-\s*\d+.*STAGE.*$/gi, "");
  clean = clean.replace(/\s*(?:第[0-9一二三四五六七八九十]+期|シーズン[0-9]+|完結編).*$/g, "");

  // Remove subtítulos de arcos após ":" ou "：" preservando o nome da franquia principal
  const colonIdx = clean.search(/[:：]/);
  if (colonIdx > 3) {
    const prefix = clean.substring(0, colonIdx).trim();
    if (prefix.length >= 3) return prefix;
  }

  return clean.trim();
}

/**
 * Obtém a configuração de logo para um anime, verificando IDs, títulos e fontes.
 * Prioriza logotipos oficiais em inglês com fundo transparente.
 * Retorna null se não houver arquivo oficial verificado, acionando o fallback tipográfico.
 */
export function getAnimeLogo(anime: SlimAnime): AnimeLogoConfig | null {
  if (!anime) return null;

  // 1. Se o objeto de anime já possui um campo de logo oficial direto
  const directLogo =
    (anime as unknown as { logo?: string; clearlogo?: string; titleLogo?: string }).logo ||
    (anime as unknown as { logo?: string; clearlogo?: string; titleLogo?: string }).clearlogo ||
    (anime as unknown as { logo?: string; clearlogo?: string; titleLogo?: string }).titleLogo;

  if (typeof directLogo === "string" && directLogo.trim().length > 0) {
    return {
      src: directLogo.trim(),
      alt: anime.titles?.english?.trim() || anime.titles?.romaji?.trim() || "Logo",
      sizeClasses:
        "h-auto w-auto max-h-14 sm:max-h-18 md:max-h-22 max-w-[260px] sm:max-w-[340px] md:max-w-[400px]",
      aspectRatioHint: "balanced",
      width: 400,
      height: 176,
    };
  }

  // Identificadores numéricos normalizados
  let anilistId = anime.anilistId;
  let malId = anime.malId;
  let kitsuId = anime.kitsuId;

  if (!anilistId && Number.isInteger(Number(anime.id))) {
    anilistId = Number(anime.id);
  } else if (!malId && typeof anime.id === "string" && anime.id.startsWith("mal-")) {
    const parsed = Number(anime.id.replace("mal-", ""));
    if (Number.isInteger(parsed)) malId = parsed;
  } else if (!kitsuId && typeof anime.id === "string" && anime.id.startsWith("kitsu-")) {
    const parsed = Number(anime.id.replace("kitsu-", ""));
    if (Number.isInteger(parsed)) kitsuId = parsed;
  }

  // Títulos originais (priorizando inglês, romaji e nativo)
  const rawTitles = [
    anime.titles?.english,
    anime.titles?.romaji,
    anime.titles?.native,
  ]
    .map((t) => t?.trim())
    .filter(Boolean) as string[];

  // 2. Busca prioritária por ID direto
  for (const def of Object.values(LOGO_DEFINITIONS)) {
    if (anilistId && def.aniListIds.includes(anilistId)) {
      return toAnimeLogoConfig(def);
    }
    if (malId && def.malIds.includes(malId)) {
      return toAnimeLogoConfig(def);
    }
  }

  // 3. Busca por padrões de título exato
  for (const def of Object.values(LOGO_DEFINITIONS)) {
    for (const title of rawTitles) {
      for (const pattern of def.titlePatterns) {
        if (pattern.test(title)) {
          return toAnimeLogoConfig(def);
        }
      }
    }
  }

  // 4. Busca resiliente pela raiz normalizada da franquia (para sequências e novas temporadas dinâmicas)
  const normalizedTitles = rawTitles
    .map(normalizeFranchiseTitle)
    .filter((t) => t.length > 0 && !rawTitles.includes(t));

  for (const def of Object.values(LOGO_DEFINITIONS)) {
    for (const title of normalizedTitles) {
      for (const pattern of def.titlePatterns) {
        if (pattern.test(title)) {
          return toAnimeLogoConfig(def);
        }
      }
    }
  }

  // Sem logo oficial verificado disponível -> ativa fallback tipográfico sem exibir imagem de outro anime
  return null;
}

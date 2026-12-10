import type { SlimAnime } from "@/lib/types";
import { getAnimeLogoUrl } from "@/lib/static-imagekit";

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
  "the-ramparts-of-ice": {
    src: "/assets/anime-logos/the-ramparts-of-ice.webp",
    alt: "The Ramparts of Ice / 氷の城壁",
    sizeClasses:
      "h-14 sm:h-17 md:h-21 w-auto max-w-[240px] sm:max-w-[310px] md:max-w-[380px]",
    aspectRatioHint: "wide",
    width: 437,
    height: 168,
    webpSrcSet:
      "/assets/anime-logos/the-ramparts-of-ice-sm.webp 284w, /assets/anime-logos/the-ramparts-of-ice.webp 437w",
    sizes: "(min-width: 768px) 219px, (min-width: 640px) 177px, 146px",
    aniListIds: [213805, 186497],
    malIds: [64534, 60852],
    titlePatterns: [
      /\b(?:the\s+)?ramparts\s+of\s+ice\b/i,
      /\bkoori\s+no\s+jouheki\b/i,
      /氷の城壁/,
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
  "firefly-wedding": {
    src: "/assets/anime-logos/firefly-wedding.webp",
    alt: "Firefly Wedding",
    sizeClasses:
      "h-13 sm:h-16 md:h-20 w-auto max-w-[240px] sm:max-w-[310px] md:max-w-[380px]",
    aspectRatioHint: "balanced",
    width: 268,
    height: 160,
    webpSrcSet:
      "/assets/anime-logos/firefly-wedding-sm.webp 170w, /assets/anime-logos/firefly-wedding.webp 268w",
    sizes: "(min-width: 768px) 134px, (min-width: 640px) 107px, 87px",
    aniListIds: [205909],
    malIds: [63293],
    titlePatterns: [
      /\bfirefly\s*wedding\b/i,
      /\bhotaru\s*no\s*yomeiri\b/i,
      /ホタルの嫁入り/,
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
  "tougen-anki": {
    src: "/assets/anime-logos/tougen-anki.webp",
    alt: "TOUGEN ANKI / 桃源暗鬼",
    sizeClasses:
      "w-[260px] sm:w-[340px] md:w-[420px] h-auto max-h-14 sm:max-h-18 md:max-h-22 max-w-full",
    aspectRatioHint: "wide",
    width: 840,
    height: 117,
    webpSrcSet:
      "/assets/anime-logos/tougen-anki-sm.webp 507w, /assets/anime-logos/tougen-anki.webp 840w",
    sizes: "(min-width: 768px) 420px, (min-width: 640px) 340px, 260px",
    aniListIds: [204650, 177474, 194835],
    malIds: [63181, 58811, 61891],
    titlePatterns: [
      /\btougen\s*anki\b/i,
      /桃源暗鬼/,
    ],
  },
  "the-exiled-heavy-knight": {
    src: "/assets/anime-logos/the-exiled-heavy-knight.webp",
    alt: "The Exiled Heavy Knight Knows How to Game the System / 追放された転生重騎士はゲーム知識で無双する",
    sizeClasses:
      "h-14 sm:h-18 md:h-22 w-auto max-w-[260px] sm:max-w-[340px] md:max-w-[420px]",
    aspectRatioHint: "wide",
    width: 360,
    height: 176,
    webpSrcSet:
      "/assets/anime-logos/the-exiled-heavy-knight-sm.webp 223w, /assets/anime-logos/the-exiled-heavy-knight.webp 360w",
    sizes: "(min-width: 768px) 180px, (min-width: 640px) 147px, 115px",
    aniListIds: [180136],
    malIds: [59741],
    titlePatterns: [
      /\b(?:the\s+)?exiled\s+heavy\s+knight\b/i,
      /\btsuihou.*(?:tensei\s+)?juukishi\b/i,
      /追放された転生重騎士/,
    ],
  },
  "blue-box": {
    src: "/assets/anime-logos/blue-box.webp",
    alt: "Blue Box Season 2 / Ao no Hako / アオのハコ",
    sizeClasses:
      "h-13 sm:h-17 md:h-21 w-auto max-w-[250px] sm:max-w-[320px] md:max-w-[390px]",
    aspectRatioHint: "wide",
    width: 683,
    height: 168,
    webpSrcSet:
      "/assets/anime-logos/blue-box-sm.webp 412w, /assets/anime-logos/blue-box.webp 683w",
    sizes: "(min-width: 768px) 342px, (min-width: 640px) 276px, 211px",
    aniListIds: [189123, 170942],
    malIds: [61323, 57181],
    titlePatterns: [
      /\bblue\s*box\b/i,
      /\bao\s+no\s+hako\b/i,
      /アオのハコ/,
    ],
  },
  "even-the-student-council-has-its-holes": {
    src: "/assets/anime-logos/even-the-student-council-has-its-holes.webp",
    alt: "Even the Student Council Has Its Holes / 生徒会にも穴はある！",
    sizeClasses:
      "h-15 sm:h-19 md:h-23 w-auto max-w-[210px] sm:max-w-[270px] md:max-w-[330px]",
    aspectRatioHint: "balanced",
    width: 393,
    height: 184,
    webpSrcSet:
      "/assets/anime-logos/even-the-student-council-has-its-holes-sm.webp 250w, /assets/anime-logos/even-the-student-council-has-its-holes.webp 393w",
    sizes: "(min-width: 768px) 196px, (min-width: 640px) 162px, 128px",
    aniListIds: [191656, 179207],
    malIds: [61578, 59276],
    titlePatterns: [
      /\b(?:even\s+the\s+)?student\s+council\s+has\s+its\s+holes\b/i,
      /\bseitokai\s+ni\s*mo\s+ana\s+wa\s+aru\b/i,
      /生徒会にも穴はある/,
    ],
  },
  "fool-night": {
    src: "/assets/anime-logos/fool-night.webp",
    alt: "Fool Night",
    sizeClasses:
      "h-12 sm:h-15 md:h-18 w-auto max-w-[260px] sm:max-w-[340px] md:max-w-[420px]",
    aspectRatioHint: "wide",
    width: 1004,
    height: 226,
    webpSrcSet:
      "/assets/anime-logos/fool-night-sm.webp 562w, /assets/anime-logos/fool-night.webp 1004w",
    sizes: "(min-width: 768px) 420px, (min-width: 640px) 340px, 260px",
    aniListIds: [213457],
    malIds: [64459],
    titlePatterns: [
      /\bfool\s*night\b/i,
      /フールナイト/,
    ],
  },
  "fx-fighter-kurumi-chan": {
    src: "/assets/anime-logos/fx-fighter-kurumi-chan.webp",
    alt: "FX Senshi Kurumi-chan",
    sizeClasses:
      "h-14 sm:h-18 md:h-22 w-auto max-w-[260px] sm:max-w-[340px] md:max-w-[420px]",
    aspectRatioHint: "wide",
    width: 1735,
    height: 722,
    webpSrcSet:
      "/assets/anime-logos/fx-fighter-kurumi-chan-sm.webp 972w, /assets/anime-logos/fx-fighter-kurumi-chan.webp 1735w",
    sizes: "(min-width: 768px) 420px, (min-width: 640px) 340px, 260px",
    aniListIds: [206401],
    malIds: [63337],
    titlePatterns: [
      /\bfx\s*fighter\s*kurumi[- ]?chan\b/i,
      /\bfx\s*senshi\s*kurumi[- ]?chan\b/i,
      /FX戦士くるみちゃん/,
    ],
  },
  "the-iceblade-sorcerer-shall-rule-the-world-ii": {
    src: "/assets/anime-logos/the-iceblade-sorcerer-shall-rule-the-world-ii.webp",
    alt: "The Iceblade Sorcerer Shall Rule the World II",
    sizeClasses:
      "h-14 sm:h-18 md:h-22 w-auto max-w-[280px] sm:max-w-[360px] md:max-w-[440px]",
    aspectRatioHint: "wide",
    width: 2191,
    height: 748,
    webpSrcSet:
      "/assets/anime-logos/the-iceblade-sorcerer-shall-rule-the-world-ii-sm.webp 1227w, /assets/anime-logos/the-iceblade-sorcerer-shall-rule-the-world-ii.webp 2191w",
    sizes: "(min-width: 768px) 440px, (min-width: 640px) 360px, 280px",
    aniListIds: [212503],
    malIds: [64254],
    titlePatterns: [
      /\biceblade\s*sorcerer.*(?:\bii\b|\b2\b|season\s*2|Ⅱ)/i,
      /\bhyouken\s*no\s*majutsushi.*(?:\bii\b|\b2\b|Ⅱ)/i,
      /冰剣の魔術師.*Ⅱ/,
    ],
  },
  "tetsuryo-meet-with-tetsudou-musume": {
    src: "/assets/anime-logos/tetsuryo-meet-with-tetsudou-musume.webp",
    alt: "TetsuRyo! meet with Tetsudou Musume",
    sizeClasses:
      "h-14 sm:h-18 md:h-22 w-auto max-w-[270px] sm:max-w-[350px] md:max-w-[430px]",
    aspectRatioHint: "wide",
    width: 1873,
    height: 623,
    webpSrcSet:
      "/assets/anime-logos/tetsuryo-meet-with-tetsudou-musume-sm.webp 1049w, /assets/anime-logos/tetsuryo-meet-with-tetsudou-musume.webp 1873w",
    sizes: "(min-width: 768px) 430px, (min-width: 640px) 350px, 270px",
    aniListIds: [199594],
    malIds: [62615],
    titlePatterns: [
      /\btetsuryou?!?\s*meet\s*with\s*tetsudou\s*musume\b/i,
      /てつりょー.*鉄道むすめ/,
    ],
  },
  "nia-liston-the-merciless-maiden": {
    src: "/assets/anime-logos/nia-liston-the-merciless-maiden.webp",
    alt: "Nia Liston: The Merciless Maiden",
    sizeClasses:
      "h-14 sm:h-18 md:h-22 w-auto max-w-[270px] sm:max-w-[350px] md:max-w-[430px]",
    aspectRatioHint: "wide",
    width: 1600,
    height: 561,
    webpSrcSet:
      "/assets/anime-logos/nia-liston-the-merciless-maiden-sm.webp 896w, /assets/anime-logos/nia-liston-the-merciless-maiden.webp 1600w",
    sizes: "(min-width: 768px) 430px, (min-width: 640px) 350px, 270px",
    aniListIds: [206949],
    malIds: [63382],
    titlePatterns: [
      /\bnia\s+liston\b/i,
      /\bkyouran\s+reijou\s+nia\s+liston\b/i,
      /凶乱令嬢ニア・リストン/,
    ],
  },
  overgeared: {
    src: "/assets/anime-logos/overgeared.webp",
    alt: "Overgeared",
    sizeClasses:
      "w-[280px] sm:w-[360px] md:w-[440px] h-auto max-h-14 sm:max-h-18 md:max-h-22 max-w-full",
    aspectRatioHint: "wide",
    width: 1756,
    height: 298,
    webpSrcSet:
      "/assets/anime-logos/overgeared-sm.webp 983w, /assets/anime-logos/overgeared.webp 1756w",
    sizes: "(min-width: 768px) 440px, (min-width: 640px) 360px, 280px",
    aniListIds: [212888],
    malIds: [64340],
    titlePatterns: [
      /\bovergeared\b/i,
      /\btempal\b/i,
      /テムパル/,
    ],
  },
  "aoashi-season-2": {
    src: "/assets/anime-logos/aoashi-season-2.webp",
    alt: "Aoashi Season 2",
    sizeClasses:
      "w-[270px] sm:w-[350px] md:w-[430px] h-auto max-h-14 sm:max-h-18 md:max-h-22 max-w-full",
    aspectRatioHint: "wide",
    width: 1600,
    height: 332,
    webpSrcSet:
      "/assets/anime-logos/aoashi-season-2-sm.webp 896w, /assets/anime-logos/aoashi-season-2.webp 1600w",
    sizes: "(min-width: 768px) 430px, (min-width: 640px) 350px, 270px",
    aniListIds: [191788],
    malIds: [61603],
    titlePatterns: [
      /\baoashi\b.*(?:\bseason\s*2\b|\b2nd\s*season\b|\b2\b)/i,
      /アオアシ\s*第?2期/,
    ],
  },
  "a-certain-dark-item": {
    src: "/assets/anime-logos/a-certain-dark-item.webp",
    alt: "A Certain Dark Item",
    sizeClasses:
      "h-13 sm:h-17 md:h-21 w-auto max-w-[270px] sm:max-w-[350px] md:max-w-[430px]",
    aspectRatioHint: "wide",
    width: 1600,
    height: 401,
    webpSrcSet:
      "/assets/anime-logos/a-certain-dark-item-sm.webp 896w, /assets/anime-logos/a-certain-dark-item.webp 1600w",
    sizes: "(min-width: 768px) 430px, (min-width: 640px) 350px, 270px",
    aniListIds: [186742],
    malIds: [61014],
    titlePatterns: [
      /\ba\s+certain\s+dark\s+item\b/i,
      /\btoaru\s+anbu\s+no\s+item\b/i,
      /とある暗部の少女共棲/,
    ],
  },
  "the-cold-sato-san-is-only-sweet-to-me": {
    src: "/assets/anime-logos/the-cold-sato-san-is-only-sweet-to-me.webp",
    alt: "The Cold Sato-san is Only Sweet to Me",
    sizeClasses:
      "h-15 sm:h-19 md:h-24 w-auto max-w-[260px] sm:max-w-[340px] md:max-w-[420px]",
    aspectRatioHint: "balanced",
    width: 1600,
    height: 677,
    webpSrcSet:
      "/assets/anime-logos/the-cold-sato-san-is-only-sweet-to-me-sm.webp 896w, /assets/anime-logos/the-cold-sato-san-is-only-sweet-to-me.webp 1600w",
    sizes: "(min-width: 768px) 420px, (min-width: 640px) 340px, 260px",
    aniListIds: [209502],
    malIds: [63754],
    titlePatterns: [
      /\b(?:the\s+)?cold\s+satou?-san\s+is\s+only\s+sweet\s+to\s+me\b/i,
      /\b(?:the\s+)?salty\s+koharu\s+has\s+a\s+soft\s+spot\s+for\s+me\b/i,
      /\bshiotaiou\s+no\s+satou-san\s+ga\s+ore\s+ni\s+dake\s+amai\b/i,
      /塩対応の佐藤さんが俺にだけ甘い/,
    ],
  },
  "chitose-is-in-the-ramune-bottle-2nd-cour": {
    src: "/assets/anime-logos/chitose-is-in-the-ramune-bottle-2nd-cour.webp",
    alt: "Chitose Is in the Ramune Bottle 2nd Cour",
    sizeClasses:
      "w-[280px] sm:w-[360px] md:w-[440px] h-auto max-h-14 sm:max-h-18 md:max-h-22 max-w-full",
    aspectRatioHint: "wide",
    width: 1500,
    height: 233,
    webpSrcSet:
      "/assets/anime-logos/chitose-is-in-the-ramune-bottle-2nd-cour-sm.webp 840w, /assets/anime-logos/chitose-is-in-the-ramune-bottle-2nd-cour.webp 1500w",
    sizes: "(min-width: 768px) 440px, (min-width: 640px) 360px, 280px",
    aniListIds: [198727, 180082],
    malIds: [62484, 59517],
    titlePatterns: [
      /\bchitose\s+is\s+in\s+the\s+ramune\s+bottle\b/i,
      /\bchitose-kun\s+wa\s+ramune\s*bin\s+no\s+naka\b/i,
      /千歳くんはラムネ瓶のなか/,
    ],
  },
  "reincarnated-as-a-sword-season-2": {
    src: "/assets/anime-logos/reincarnated-as-a-sword-season-2.webp",
    alt: "Reincarnated as a Sword Season 2",
    sizeClasses:
      "h-14 sm:h-18 md:h-22 w-auto max-w-[270px] sm:max-w-[350px] md:max-w-[430px]",
    aspectRatioHint: "wide",
    width: 1600,
    height: 549,
    webpSrcSet:
      "/assets/anime-logos/reincarnated-as-a-sword-season-2-sm.webp 896w, /assets/anime-logos/reincarnated-as-a-sword-season-2.webp 1600w",
    sizes: "(min-width: 768px) 430px, (min-width: 640px) 350px, 270px",
    aniListIds: [159042],
    malIds: [53913],
    titlePatterns: [
      /\breincarnated\s+as\s+a\s+sword\b.*(?:\bseason\s*2\b|\b2nd\s*season\b|\bii\b|\b2\b)/i,
      /\btensei\s+shitara\s+ken\s+deshita\b.*(?:\bseason\s*2\b|\b2nd\s*season\b|\bii\b|\b2\b)/i,
      /転生したら剣でした.*(?:第?2期|Ⅱ|2)/,
    ],
  },
  "the-worlds-strongest-witch": {
    src: "/assets/anime-logos/the-worlds-strongest-witch.webp",
    alt: "The World's Strongest Witch",
    sizeClasses:
      "h-13 sm:h-17 md:h-20 w-auto max-w-[270px] sm:max-w-[350px] md:max-w-[430px]",
    aspectRatioHint: "wide",
    width: 1600,
    height: 380,
    webpSrcSet:
      "/assets/anime-logos/the-worlds-strongest-witch-sm.webp 896w, /assets/anime-logos/the-worlds-strongest-witch.webp 1600w",
    sizes: "(min-width: 768px) 430px, (min-width: 640px) 350px, 270px",
    aniListIds: [211778],
    malIds: [64084],
    titlePatterns: [
      /\b(?:the\s+)?world'?s\s+strongest\s+witch\b/i,
      /\bsekai\s+saikyou\s+no\s+majo\b/i,
      /世界最強の魔女/,
    ],
  },
  "the-detective-is-already-dead-season-2": {
    src: "/assets/anime-logos/the-detective-is-already-dead-season-2.webp",
    alt: "The Detective Is Already Dead Season 2",
    sizeClasses:
      "h-16 sm:h-20 md:h-24 w-auto max-w-[200px] sm:max-w-[250px] md:max-w-[290px]",
    aspectRatioHint: "tall",
    width: 1400,
    height: 1086,
    webpSrcSet:
      "/assets/anime-logos/the-detective-is-already-dead-season-2-sm.webp 784w, /assets/anime-logos/the-detective-is-already-dead-season-2.webp 1400w",
    sizes: "(min-width: 768px) 290px, (min-width: 640px) 250px, 200px",
    aniListIds: [152677, 128712],
    malIds: [52480, 46471],
    titlePatterns: [
      /\b(?:the\s+)?detective\s+is\s+already\s+dead\b/i,
      /\btantei\s+wa\s+mou,?\s+shindeiru\b/i,
      /探偵はもう、死んでいる/,
    ],
  },
  "ranma-1-2-2024-season-3": {
    src: "/assets/anime-logos/ranma-1-2-2024-season-3.webp",
    alt: "Ranma 1/2 (2024) Season 3",
    sizeClasses:
      "h-13 sm:h-17 md:h-21 w-auto max-w-[270px] sm:max-w-[350px] md:max-w-[430px]",
    aspectRatioHint: "wide",
    width: 1592,
    height: 404,
    webpSrcSet:
      "/assets/anime-logos/ranma-1-2-2024-season-3-sm.webp 892w, /assets/anime-logos/ranma-1-2-2024-season-3.webp 1592w",
    sizes: "(min-width: 768px) 430px, (min-width: 640px) 350px, 270px",
    aniListIds: [209872, 185731, 178533],
    malIds: [63801, 60564, 59145],
    titlePatterns: [
      /\branma\s*(?:1\/2|½)\s*\(2024\)/i,
      /\branma\s*(?:1\/2|½)\b/i,
      /らんま\s*1\/2/,
    ],
  },
  "magical-explorer": {
    src: "/assets/anime-logos/magical-explorer.webp",
    alt: "Magical Explorer",
    sizeClasses:
      "h-15 sm:h-19 md:h-24 w-auto max-w-[260px] sm:max-w-[340px] md:max-w-[420px]",
    aspectRatioHint: "balanced",
    width: 1411,
    height: 689,
    webpSrcSet:
      "/assets/anime-logos/magical-explorer-sm.webp 790w, /assets/anime-logos/magical-explorer.webp 1411w",
    sizes: "(min-width: 768px) 420px, (min-width: 640px) 340px, 260px",
    aniListIds: [169581],
    malIds: [56733],
    titlePatterns: [
      /\bmagical\s*[★☆]?\s*explorer\b/i,
      /マジカル\s*[★☆]?\s*エクスプローラー/,
    ],
  },
  "romelia-war-chronicle": {
    src: "/assets/anime-logos/romelia-war-chronicle.webp",
    alt: "Romelia War Chronicle",
    sizeClasses:
      "h-13 sm:h-17 md:h-20 w-auto max-w-[270px] sm:max-w-[350px] md:max-w-[430px]",
    aspectRatioHint: "wide",
    width: 1517,
    height: 366,
    webpSrcSet:
      "/assets/anime-logos/romelia-war-chronicle-sm.webp 850w, /assets/anime-logos/romelia-war-chronicle.webp 1517w",
    sizes: "(min-width: 768px) 430px, (min-width: 640px) 350px, 270px",
    aniListIds: [180894, 219243],
    malIds: [59787, 65298],
    titlePatterns: [
      /\bromelia\s+war\s+chronicle\b/i,
      /\bromelia\s+senki\b/i,
      /ロメリア戦記/,
    ],
  },
  "a-wild-last-boss-appeared-season-2": {
    src: "/assets/anime-logos/a-wild-last-boss-appeared-season-2.webp",
    alt: "A Wild Last Boss Appeared! Season 2",
    sizeClasses:
      "h-15 sm:h-19 md:h-24 w-auto max-w-[260px] sm:max-w-[340px] md:max-w-[420px]",
    aspectRatioHint: "balanced",
    width: 1535,
    height: 758,
    webpSrcSet:
      "/assets/anime-logos/a-wild-last-boss-appeared-season-2-sm.webp 860w, /assets/anime-logos/a-wild-last-boss-appeared-season-2.webp 1535w",
    sizes: "(min-width: 768px) 420px, (min-width: 640px) 340px, 260px",
    aniListIds: [204389],
    malIds: [63140],
    titlePatterns: [
      /\b(?:a\s+)?wild\s+last\s+boss\s+appeared!?\b.*(?:\bseason\s*2\b|\b2nd\s*season\b|\bii\b|\b2\b)/i,
      /\byasei\s+no\s+last\s+boss\s+ga\s+arawareta!?\b.*(?:\bseason\s*2\b|\b2nd\s*season\b|\bii\b|\b2\b)/i,
      /野生のラスボスが現れた！?\s*(?:第?2期|Ⅱ|2)/,
    ],
  },
  "a-tale-of-the-secret-saint": {
    src: "/assets/anime-logos/a-tale-of-the-secret-saint.webp",
    alt: "A Tale of the Secret Saint",
    sizeClasses:
      "h-13 sm:h-17 md:h-21 w-auto max-w-[280px] sm:max-w-[360px] md:max-w-[440px]",
    aspectRatioHint: "wide",
    width: 1500,
    height: 400,
    webpSrcSet:
      "/assets/anime-logos/a-tale-of-the-secret-saint-sm.webp 800w, /assets/anime-logos/a-tale-of-the-secret-saint.webp 1500w",
    sizes: "(min-width: 768px) 440px, (min-width: 640px) 360px, 280px",
    aniListIds: [187402],
    malIds: [61153],
    titlePatterns: [
      /\btale\s+of\s+the\s+secret\s+saint\b/i,
      /\btensei\s+shita\s+daiseijo\s+wa\b/i,
      /転生した大聖者/,
    ],
  },
  "the-vermilion-mask": {
    src: "/assets/anime-logos/the-vermilion-mask.webp",
    alt: "The Vermilion Mask",
    sizeClasses:
      "h-13 sm:h-17 md:h-21 w-auto max-w-[270px] sm:max-w-[350px] md:max-w-[430px]",
    aspectRatioHint: "wide",
    width: 1500,
    height: 400,
    webpSrcSet:
      "/assets/anime-logos/the-vermilion-mask-sm.webp 800w, /assets/anime-logos/the-vermilion-mask.webp 1500w",
    sizes: "(min-width: 768px) 430px, (min-width: 640px) 350px, 270px",
    aniListIds: [195571],
    malIds: [61999],
    titlePatterns: [
      /\bvermilion\s+mask\b/i,
      /\bshuiro\s+no\s+kamen\b/i,
      /朱色の仮面/,
    ],
  },
};

function toAnimeLogoConfig(
  def: (typeof LOGO_DEFINITIONS)[string],
): AnimeLogoConfig {
  const src = getAnimeLogoUrl(def.src);
  let webpSrcSet = def.webpSrcSet;
  if (webpSrcSet) {
    webpSrcSet = webpSrcSet.replace(/\/assets\/anime-logos\/([^\s,]+)/g, (_, filename) => getAnimeLogoUrl(filename));
  }
  return {
    src,
    alt: def.alt,
    sizeClasses: def.sizeClasses,
    aspectRatioHint: def.aspectRatioHint,
    width: def.width,
    height: def.height,
    webpSrcSet,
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

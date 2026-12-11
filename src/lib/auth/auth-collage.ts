import { optimizeImageUrl } from "@/lib/image-utils";

export interface AuthCollageTile {
  id: string;
  anilistId: number;
  title: string;
  rawCoverUrl: string;
  coverUrl: string;
  gridClass: string;
  objectPosition?: string;
}

/**
 * Capas reais já presentes no catálogo do Hikari (AniList CDN otimizado via optimizeImageUrl),
 * organizadas em mosaico fixo 4x7 (28 células preenchidas sem lacunas) com tamanhos variados.
 */
const RAW_COLLAGE_TILES: Omit<AuthCollageTile, "coverUrl">[] = [
  {
    id: "frieren",
    anilistId: 154587,
    title: "Sousou no Frieren",
    rawCoverUrl:
      "https://s4.anilist.co/file/anilistcdn/media/anime/cover/medium/bx154587-qQTzQnEJJ3oB.jpg",
    gridClass: "col-span-2 row-span-2",
    objectPosition: "object-[50%_18%]",
  },
  {
    id: "jujutsu-kaisen",
    anilistId: 113415,
    title: "Jujutsu Kaisen",
    rawCoverUrl:
      "https://s4.anilist.co/file/anilistcdn/media/anime/cover/medium/bx113415-LHBAeoZDIsnF.jpg",
    gridClass: "col-span-1 row-span-2",
    objectPosition: "object-[50%_20%]",
  },
  {
    id: "attack-on-titan",
    anilistId: 16498,
    title: "Shingeki no Kyojin",
    rawCoverUrl:
      "https://s4.anilist.co/file/anilistcdn/media/anime/cover/medium/bx16498-buvcRTBx4NSm.jpg",
    gridClass: "col-span-1 row-span-1",
    objectPosition: "object-[50%_18%]",
  },
  {
    id: "chainsaw-man",
    anilistId: 127230,
    title: "Chainsaw Man",
    rawCoverUrl:
      "https://s4.anilist.co/file/anilistcdn/media/anime/cover/medium/bx127230-DdP4vAdssLoz.png",
    gridClass: "col-span-1 row-span-1",
    objectPosition: "object-[50%_20%]",
  },
  {
    id: "demon-slayer",
    anilistId: 101922,
    title: "Kimetsu no Yaiba",
    rawCoverUrl:
      "https://s4.anilist.co/file/anilistcdn/media/anime/cover/medium/bx101922-WBsBl0ClmgYL.jpg",
    gridClass: "col-span-1 row-span-1",
    objectPosition: "object-[50%_20%]",
  },
  {
    id: "solo-leveling",
    anilistId: 151807,
    title: "Solo Leveling",
    rawCoverUrl:
      "https://s4.anilist.co/file/anilistcdn/media/anime/cover/medium/bx151807-it355ZgzquUd.png",
    gridClass: "col-span-1 row-span-1",
    objectPosition: "object-[50%_18%]",
  },
  {
    id: "one-piece",
    anilistId: 21,
    title: "One Piece",
    rawCoverUrl:
      "https://s4.anilist.co/file/anilistcdn/media/anime/cover/medium/bx21-ELSYx3yMPcKM.jpg",
    gridClass: "col-span-2 row-span-2",
    objectPosition: "object-[50%_20%]",
  },
  {
    id: "spy-x-family",
    anilistId: 140960,
    title: "Spy x Family",
    rawCoverUrl:
      "https://s4.anilist.co/file/anilistcdn/media/anime/cover/medium/bx140960-Kb6R5nYQfjmP.jpg",
    gridClass: "col-span-1 row-span-2",
    objectPosition: "object-[50%_16%]",
  },
  {
    id: "death-note",
    anilistId: 1535,
    title: "Death Note",
    rawCoverUrl:
      "https://s4.anilist.co/file/anilistcdn/media/anime/cover/medium/bx1535-kUgkcrfOrkUM.jpg",
    gridClass: "col-span-1 row-span-1",
    objectPosition: "object-[50%_20%]",
  },
  {
    id: "cyberpunk-edgerunners",
    anilistId: 120377,
    title: "Cyberpunk: Edgerunners",
    rawCoverUrl:
      "https://s4.anilist.co/file/anilistcdn/media/anime/cover/medium/bx120377-ayZPoxiWt4Li.jpg",
    gridClass: "col-span-1 row-span-1",
    objectPosition: "object-[50%_20%]",
  },
  {
    id: "dandadan",
    anilistId: 171018,
    title: "Dandadan",
    rawCoverUrl:
      "https://s4.anilist.co/file/anilistcdn/media/anime/cover/medium/bx171018-60q1B6GK2Ghb.jpg",
    gridClass: "col-span-1 row-span-1",
    objectPosition: "object-[50%_18%]",
  },
  {
    id: "hunter-x-hunter",
    anilistId: 11061,
    title: "Hunter x Hunter (2011)",
    rawCoverUrl:
      "https://s4.anilist.co/file/anilistcdn/media/anime/cover/medium/bx11061-y5gsT1hoHuHw.png",
    gridClass: "col-span-1 row-span-1",
    objectPosition: "object-[50%_20%]",
  },
  {
    id: "fmab",
    anilistId: 5114,
    title: "Fullmetal Alchemist: Brotherhood",
    rawCoverUrl:
      "https://s4.anilist.co/file/anilistcdn/media/anime/cover/medium/bx5114-nSWCgQlmOMtj.jpg",
    gridClass: "col-span-2 row-span-2",
    objectPosition: "object-[50%_20%]",
  },
  {
    id: "bleach",
    anilistId: 269,
    title: "Bleach",
    rawCoverUrl:
      "https://s4.anilist.co/file/anilistcdn/media/anime/cover/medium/bx269-d2GmRkJbMopq.png",
    gridClass: "col-span-1 row-span-1",
    objectPosition: "object-[50%_20%]",
  },
  {
    id: "steins-gate",
    anilistId: 9253,
    title: "Steins;Gate",
    rawCoverUrl:
      "https://s4.anilist.co/file/anilistcdn/media/anime/cover/medium/bx9253-tIUXF2gfU8Sg.jpg",
    gridClass: "col-span-1 row-span-2",
    objectPosition: "object-[50%_20%]",
  },
  {
    id: "cowboy-bebop",
    anilistId: 1,
    title: "Cowboy Bebop",
    rawCoverUrl:
      "https://s4.anilist.co/file/anilistcdn/media/anime/cover/medium/bx1-GCsPm7waJ4kS.png",
    gridClass: "col-span-1 row-span-1",
    objectPosition: "object-[50%_20%]",
  },
];

export const AUTH_COLLAGE_TILES: readonly AuthCollageTile[] =
  RAW_COLLAGE_TILES.map((tile) => ({
    ...tile,
    coverUrl: optimizeImageUrl(tile.rawCoverUrl, 160),
  }));

const warmedCollageUrls = new Set<string>();
const decodedCollageUrls = new Set<string>();

/**
 * Aquece o cache HTTP do navegador para as 16 capas da colagem sem duplicar requisições
 * nem bloquear a abertura ou interatividade do formulário de autenticação.
 */
export function warmAuthCollageImages(): void {
  if (typeof window === "undefined" || typeof Image === "undefined") {
    return;
  }

  for (const tile of AUTH_COLLAGE_TILES) {
    if (warmedCollageUrls.has(tile.coverUrl)) {
      continue;
    }
    warmedCollageUrls.add(tile.coverUrl);

    const img = new Image();
    img.decoding = "async";
    img.referrerPolicy = "no-referrer";
    img.onload = () => {
      decodedCollageUrls.add(tile.coverUrl);
    };
    img.src = tile.coverUrl;
  }
}

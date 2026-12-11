import { genreLabel } from "@/lib/labels";

export interface CuratedGenreAnimeEntry {
  id: number;
  title: string;
  fallbackImage: string;
}

export interface GenreCatalogItem {
  genre: string;
  label: string;
  covers: string[];
}

export interface CuratedGenreMediaRow {
  id: number;
  genres?: string[] | null;
  bannerImage?: string | null;
  coverImage?: {
    extraLarge?: string | null;
    large?: string | null;
  } | null;
}

export const CURATED_GENRE_ANIME_MAP: Record<
  string,
  readonly [
    CuratedGenreAnimeEntry,
    CuratedGenreAnimeEntry,
    CuratedGenreAnimeEntry,
  ]
> = {
  Action: [
    {
      id: 5114,
      title: "Fullmetal Alchemist: Brotherhood",
      fallbackImage:
        "https://s4.anilist.co/file/anilistcdn/media/anime/banner/5114-q0V5URebphSG.jpg",
    },
    {
      id: 11061,
      title: "Hunter x Hunter (2011)",
      fallbackImage:
        "https://s4.anilist.co/file/anilistcdn/media/anime/banner/11061-8WkkTZ6duKpq.jpg",
    },
    {
      id: 21507,
      title: "Mob Psycho 100",
      fallbackImage:
        "https://s4.anilist.co/file/anilistcdn/media/anime/banner/21507-Qx8bGsLXUgLo.jpg",
    },
  ],
  Adventure: [
    {
      id: 97986,
      title: "Made in Abyss",
      fallbackImage:
        "https://s4.anilist.co/file/anilistcdn/media/anime/banner/97986-C55UnbJKB7ZF.jpg",
    },
    {
      id: 14513,
      title: "Magi: The Labyrinth of Magic",
      fallbackImage:
        "https://s4.anilist.co/file/anilistcdn/media/anime/banner/14513-DDBxCumOyPIa.jpg",
    },
    {
      id: 486,
      title: "Kino's Journey",
      fallbackImage:
        "https://s4.anilist.co/file/anilistcdn/media/anime/banner/486-cDPgzYdzHNEq.jpg",
    },
  ],
  Comedy: [
    {
      id: 918,
      title: "Gintama",
      fallbackImage:
        "https://s4.anilist.co/file/anilistcdn/media/anime/banner/918-bljqHE1PFArH.jpg",
    },
    {
      id: 10165,
      title: "Nichijou",
      fallbackImage:
        "https://s4.anilist.co/file/anilistcdn/media/anime/banner/10165-1O0xQsic1qpB.jpg",
    },
    {
      id: 100922,
      title: "Grand Blue",
      fallbackImage:
        "https://s4.anilist.co/file/anilistcdn/media/anime/banner/100922-ef1bBJCUCfxk.jpg",
    },
  ],
  Drama: [
    {
      id: 21827,
      title: "Violet Evergarden",
      fallbackImage:
        "https://s4.anilist.co/file/anilistcdn/media/anime/banner/21827-ROucgYiiiSpR.jpg",
    },
    {
      id: 4181,
      title: "Clannad: After Story",
      fallbackImage:
        "https://s4.anilist.co/file/anilistcdn/media/anime/banner/4181.jpg",
    },
    {
      id: 20954,
      title: "A Silent Voice",
      fallbackImage:
        "https://s4.anilist.co/file/anilistcdn/media/anime/banner/20954-f30bHMXa5Qoe.jpg",
    },
  ],
  Ecchi: [
    {
      id: 11617,
      title: "High School DxD",
      fallbackImage:
        "https://s4.anilist.co/file/anilistcdn/media/anime/banner/11617-oLkTAGcyAwcU.jpg",
    },
    {
      id: 3455,
      title: "To LOVE-Ru",
      fallbackImage:
        "https://s4.anilist.co/file/anilistcdn/media/anime/banner/3455.jpg",
    },
    {
      id: 20807,
      title: "Prison School",
      fallbackImage:
        "https://s4.anilist.co/file/anilistcdn/media/anime/banner/20807-IHYC4Qby3dkT.jpg",
    },
  ],
  Sports: [
    {
      id: 20464,
      title: "Haikyuu!!",
      fallbackImage:
        "https://s4.anilist.co/file/anilistcdn/media/anime/banner/20464-PpYjO9cPN1gs.jpg",
    },
    {
      id: 11771,
      title: "Kuroko no Basket",
      fallbackImage:
        "https://s4.anilist.co/file/anilistcdn/media/anime/banner/11771-Bjm9Q0ow0nEh.jpg",
    },
    {
      id: 21709,
      title: "Yuri!!! on Ice",
      fallbackImage:
        "https://s4.anilist.co/file/anilistcdn/media/anime/banner/21709-5AqBq4m5bE7S.jpg",
    },
  ],
  Fantasy: [
    {
      id: 154587,
      title: "Frieren: Beyond Journey's End",
      fallbackImage:
        "https://s4.anilist.co/file/anilistcdn/media/anime/banner/154587-ivXNJ23SM1xB.jpg",
    },
    {
      id: 108465,
      title: "Mushoku Tensei",
      fallbackImage:
        "https://s4.anilist.co/file/anilistcdn/media/anime/banner/108465-RgsRpTMhP9Sv.jpg",
    },
    {
      id: 21355,
      title: "Re:Zero",
      fallbackImage:
        "https://s4.anilist.co/file/anilistcdn/media/anime/banner/21355-f9SjOfEJMk5P.jpg",
    },
  ],
  "Sci-Fi": [
    {
      id: 9253,
      title: "Steins;Gate",
      fallbackImage:
        "https://s4.anilist.co/file/anilistcdn/media/anime/banner/n9253-JIhmKgBKsWUN.jpg",
    },
    {
      id: 1,
      title: "Cowboy Bebop",
      fallbackImage:
        "https://s4.anilist.co/file/anilistcdn/media/anime/banner/1-OquNCNB6srGe.jpg",
    },
    {
      id: 13601,
      title: "Psycho-Pass",
      fallbackImage:
        "https://s4.anilist.co/file/anilistcdn/media/anime/banner/13601-YrCmS1oY4uBZ.jpg",
    },
  ],
  "Mahou Shoujo": [
    {
      id: 232,
      title: "Cardcaptor Sakura",
      fallbackImage:
        "https://s4.anilist.co/file/anilistcdn/media/anime/banner/232-jnE0kGIWIRIS.jpg",
    },
    {
      id: 9756,
      title: "Puella Magi Madoka Magica",
      fallbackImage:
        "https://s4.anilist.co/file/anilistcdn/media/anime/banner/9756-d5M8NffgJJHB.jpg",
    },
    {
      id: 530,
      title: "Sailor Moon",
      fallbackImage:
        "https://s4.anilist.co/file/anilistcdn/media/anime/banner/530.jpg",
    },
  ],
  Mecha: [
    {
      id: 1575,
      title: "Code Geass",
      fallbackImage:
        "https://s4.anilist.co/file/anilistcdn/media/anime/banner/1575.jpg",
    },
    {
      id: 2001,
      title: "Tengen Toppa Gurren Lagann",
      fallbackImage:
        "https://s4.anilist.co/file/anilistcdn/media/anime/banner/2001-3eWhvkau8NV3.jpg",
    },
    {
      id: 116589,
      title: "86 Eighty-Six",
      fallbackImage:
        "https://s4.anilist.co/file/anilistcdn/media/anime/banner/116589-SqwYWzaZCdD5.jpg",
    },
  ],
  Mystery: [
    {
      id: 12189,
      title: "Hyouka",
      fallbackImage:
        "https://s4.anilist.co/file/anilistcdn/media/anime/banner/12189-TG0peUcKFqur.jpg",
    },
    {
      id: 21234,
      title: "Erased",
      fallbackImage:
        "https://s4.anilist.co/file/anilistcdn/media/anime/banner/21234-7lfSSPoMmwr2.jpg",
    },
    {
      id: 161645,
      title: "The Apothecary Diaries",
      fallbackImage:
        "https://s4.anilist.co/file/anilistcdn/media/anime/banner/161645-oqzTZYIvviWI.jpg",
    },
  ],
  Music: [
    {
      id: 5680,
      title: "K-ON!",
      fallbackImage:
        "https://s4.anilist.co/file/anilistcdn/media/anime/banner/5680-Mc9n4eFI4i0Y.jpg",
    },
    {
      id: 20665,
      title: "Your Lie in April",
      fallbackImage:
        "https://s4.anilist.co/file/anilistcdn/media/anime/banner/20665-j4kSsfhfkM24.jpg",
    },
    {
      id: 130003,
      title: "Bocchi the Rock!",
      fallbackImage:
        "https://s4.anilist.co/file/anilistcdn/media/anime/banner/130003-5F90a7BtsPQN.jpg",
    },
  ],
  Psychological: [
    {
      id: 19,
      title: "Monster",
      fallbackImage:
        "https://s4.anilist.co/file/anilistcdn/media/anime/banner/19-kJhwsB0Z97tL.jpg",
    },
    {
      id: 1535,
      title: "Death Note",
      fallbackImage:
        "https://s4.anilist.co/file/anilistcdn/media/anime/banner/1535.jpg",
    },
    {
      id: 437,
      title: "Perfect Blue",
      fallbackImage:
        "https://s4.anilist.co/file/anilistcdn/media/anime/banner/437-3yMVTyN7gl2A.jpg",
    },
  ],
  Romance: [
    {
      id: 101921,
      title: "Kaguya-sama: Love is War",
      fallbackImage:
        "https://s4.anilist.co/file/anilistcdn/media/anime/banner/101921-GgvvFhlNhzlF.jpg",
    },
    {
      id: 124080,
      title: "Horimiya",
      fallbackImage:
        "https://s4.anilist.co/file/anilistcdn/media/anime/banner/124080-ARyLAHHgikRq.jpg",
    },
    {
      id: 4224,
      title: "Toradora!",
      fallbackImage:
        "https://s4.anilist.co/file/anilistcdn/media/anime/banner/4224-iPUOHdMde27j.jpg",
    },
  ],
  "Slice of Life": [
    {
      id: 20722,
      title: "Barakamon",
      fallbackImage:
        "https://s4.anilist.co/file/anilistcdn/media/anime/banner/20722-vjD7BMct1l1n.jpg",
    },
    {
      id: 98444,
      title: "Yuru Camp",
      fallbackImage:
        "https://s4.anilist.co/file/anilistcdn/media/anime/banner/98444-FpH9lzLiafe9.jpg",
    },
    {
      id: 17549,
      title: "Non Non Biyori",
      fallbackImage:
        "https://s4.anilist.co/file/anilistcdn/media/anime/banner/17549-J7bDkafpjQ0D.jpg",
    },
  ],
  Supernatural: [
    {
      id: 20447,
      title: "Noragami",
      fallbackImage:
        "https://s4.anilist.co/file/anilistcdn/media/anime/banner/20447-nlgQQzcgWbgw.jpg",
    },
    {
      id: 5081,
      title: "Bakemonogatari",
      fallbackImage:
        "https://s4.anilist.co/file/anilistcdn/media/anime/banner/n5081-0Zcn5GOFYHMc.jpg",
    },
    {
      id: 4081,
      title: "Natsume's Book of Friends",
      fallbackImage:
        "https://s4.anilist.co/file/anilistcdn/media/anime/banner/4081-dbeE4uMExtgc.jpg",
    },
  ],
  Horror: [
    {
      id: 11111,
      title: "Another",
      fallbackImage:
        "https://s4.anilist.co/file/anilistcdn/media/anime/banner/11111.jpg",
    },
    {
      id: 934,
      title: "Higurashi no Naku Koro ni",
      fallbackImage:
        "https://s4.anilist.co/file/anilistcdn/media/anime/banner/n934-p227WvkFZ7XX.jpg",
    },
    {
      id: 125428,
      title: "High-Rise Invasion",
      fallbackImage:
        "https://s4.anilist.co/file/anilistcdn/media/anime/banner/125428-rCdgk7rfx0Sk.jpg",
    },
  ],
  Thriller: [
    {
      id: 3002,
      title: "Kaiji: Ultimate Survivor",
      fallbackImage:
        "https://s4.anilist.co/file/anilistcdn/media/anime/banner/3002-HcG6WRNYf5BC.jpg",
    },
    {
      id: 101759,
      title: "The Promised Neverland",
      fallbackImage:
        "https://s4.anilist.co/file/anilistcdn/media/anime/banner/101759-MhlCoeqnODso.jpg",
    },
    {
      id: 20661,
      title: "Terror in Resonance",
      fallbackImage:
        "https://s4.anilist.co/file/anilistcdn/media/anime/banner/20661-JwMKrCzeSTZ7.png",
    },
  ],
};

export function normalizeCuratedGenreKey(genre: string): string {
  const trimmed = genre.trim();
  if (trimmed === "MahouShoujo") return "Mahou Shoujo";
  if (CURATED_GENRE_ANIME_MAP[trimmed]) return trimmed;
  const lower = trimmed.toLowerCase();
  const matched = Object.keys(CURATED_GENRE_ANIME_MAP).find(
    (key) => key.toLowerCase() === lower,
  );
  return matched ?? trimmed;
}

export function getCuratedGenreEntries(
  genre: string,
): readonly CuratedGenreAnimeEntry[] {
  const canonical = normalizeCuratedGenreKey(genre);
  return CURATED_GENRE_ANIME_MAP[canonical] ?? [];
}

export const ALL_CURATED_GENRE_ANIME_IDS: number[] = Array.from(
  new Set(
    Object.values(CURATED_GENRE_ANIME_MAP).flatMap((entries) =>
      entries.map((entry) => entry.id),
    ),
  ),
);

export const DEFAULT_GENRE_LIST: string[] = Object.keys(
  CURATED_GENRE_ANIME_MAP,
).sort((a, b) => a.localeCompare(b));

export async function resolveCuratedGenresCatalog(
  genres: string[],
  fetchMediaBatch: (ids: number[]) => Promise<CuratedGenreMediaRow[]>,
): Promise<GenreCatalogItem[]> {
  const mediaById = new Map<number, CuratedGenreMediaRow>();
  const batchSize = 45;
  const batches: number[][] = [];
  for (let i = 0; i < ALL_CURATED_GENRE_ANIME_IDS.length; i += batchSize) {
    batches.push(ALL_CURATED_GENRE_ANIME_IDS.slice(i, i + batchSize));
  }

  try {
    const results = await Promise.all(
      batches.map((batch) => fetchMediaBatch(batch)),
    );
    for (const group of results) {
      for (const item of group) {
        if (item?.id) {
          mediaById.set(item.id, item);
        }
      }
    }
  } catch {
    // Em caso de indisponibilidade temporária da AniList, preserva exatamente
    // as imagens verificadas dos IDs curados sem substituir por outros animes.
  }

  const usedGlobalIds = new Set<number>();

  return genres.map((genre) => {
    const canonicalGenre = normalizeCuratedGenreKey(genre);
    const curatedEntries = getCuratedGenreEntries(canonicalGenre);
    const covers: string[] = [];

    for (const entry of curatedEntries) {
      if (usedGlobalIds.has(entry.id)) {
        continue;
      }
      const media = mediaById.get(entry.id);
      if (media) {
        const mediaGenres = Array.isArray(media.genres) ? media.genres : [];
        const matchesGenre = mediaGenres.some(
          (g) => g.toLowerCase() === canonicalGenre.toLowerCase(),
        );
        if (!matchesGenre) {
          continue;
        }
        const resolvedImage =
          media.bannerImage ||
          media.coverImage?.extraLarge ||
          media.coverImage?.large ||
          entry.fallbackImage;
        if (resolvedImage) {
          usedGlobalIds.add(entry.id);
          covers.push(resolvedImage);
          continue;
        }
      }

      if (entry.fallbackImage) {
        usedGlobalIds.add(entry.id);
        covers.push(entry.fallbackImage);
      }
    }

    return {
      genre,
      label: genreLabel(genre),
      covers: covers.slice(0, 3),
    };
  });
}

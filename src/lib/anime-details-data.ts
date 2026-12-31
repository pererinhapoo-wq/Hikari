import bannerImg from "@/assets/images/hikari_featured_banner_1798701691048.jpg";
import posterImg from "@/assets/images/hikari_featured_poster_1798701692101.jpg";
import lyraImg from "@/assets/images/char_portrait_lyra_1798701691662.jpg";
import kaitoImg from "@/assets/images/char_portrait_kaito_1798701692673.jpg";
import soraImg from "@/assets/images/char_portrait_sora_1798701693076.jpg";
import harutoImg from "@/assets/images/char_portrait_haruto_1798701693065.jpg";
import { FALLBACK_ANIMES } from "@/lib/fallback-catalog";
import type { Anime, AnimeCharacter, AnimeStaff } from "@/lib/types";

const DEFAULT_CHARACTERS: AnimeCharacter[] = [
  {
    id: 176754,
    role: "MAIN",
    name: { full: "Frieren", native: "フリーレン" },
    image: lyraImg,
    voiceActors: [
      {
        id: 112641,
        name: { full: "Atsumi Tanezaki", native: "種﨑敦美" },
        language: "Japanese",
      },
      {
        id: 901011,
        name: { full: "Jacque Souza", native: "" },
        language: "Portuguese (BR)",
      },
    ],
  },
  {
    id: 184313,
    role: "MAIN",
    name: { full: "Fern", native: "フェルン" },
    image: soraImg,
    voiceActors: [
      {
        id: 118829,
        name: { full: "Kana Ichinose", native: "市ノ瀬加那" },
        language: "Japanese",
      },
      {
        id: 901012,
        name: { full: "Bruna Laynes", native: "" },
        language: "Portuguese (BR)",
      },
    ],
  },
  {
    id: 184314,
    role: "MAIN",
    name: { full: "Stark", native: "シュタルク" },
    image: kaitoImg,
    voiceActors: [
      {
        id: 120714,
        name: { full: "Chiaki Kobayashi", native: "小林千晃" },
        language: "Japanese",
      },
      {
        id: 901013,
        name: { full: "Lucas Gama", native: "" },
        language: "Portuguese (BR)",
      },
    ],
  },
  {
    id: 184315,
    role: "SUPPORTING",
    name: { full: "Himmel", native: "ヒンメル" },
    image: harutoImg,
    voiceActors: [
      {
        id: 95270,
        name: { full: "Nobuhiko Okamoto", native: "岡本信彦" },
        language: "Japanese",
      },
      {
        id: 901014,
        name: { full: "Vagner Fagundes", native: "" },
        language: "Portuguese (BR)",
      },
    ],
  },
  {
    id: 184316,
    role: "SUPPORTING",
    name: { full: "Heiter", native: "ハイター" },
    voiceActors: [
      {
        id: 95241,
        name: { full: "Hiroki Touchi", native: "東地宏樹" },
        language: "Japanese",
      },
      {
        id: 901015,
        name: { full: "Mauro Castro", native: "" },
        language: "Portuguese (BR)",
      },
    ],
  },
  {
    id: 184317,
    role: "SUPPORTING",
    name: { full: "Eisen", native: "アイゼン" },
    voiceActors: [
      {
        id: 95632,
        name: { full: "Yoji Ueda", native: "上田燿司" },
        language: "Japanese",
      },
      {
        id: 901016,
        name: { full: "César Emílio", native: "" },
        language: "Portuguese (BR)",
      },
    ],
  },
];

const DEFAULT_STAFF: AnimeStaff[] = [
  { id: 101, role: "Director", name: "Keiichirou Saitou" },
  { id: 102, role: "Assistant Director", name: "Tomohiro Fujii" },
  { id: 103, role: "Original Creator", name: "Kanehito Yamada" },
  { id: 104, role: "Series Composition", name: "Tomohiro Suzuki" },
  { id: 105, role: "Character Design", name: "Reiko Nagasawa" },
  { id: 106, role: "Art Director", name: "Sawako Takagi" },
  { id: 107, role: "Chief Animation Director", name: "Reiko Nagasawa" },
  { id: 108, role: "Color Design", name: "Harue Ohno" },
  { id: 109, role: "Music", name: "Evan Call" },
  { id: 110, role: "Sound Director", name: "Shouji Hata" },
  { id: 111, role: "Editing", name: "Kashiko Kimura" },
  { id: 112, role: "Producer", name: "Yuichiro Fukushi" },
];

export const FEATURED_ANIME_ID = "kitsu-46474";

export const CATALOG_ANIMES: Anime[] = FALLBACK_ANIMES.map((base) => {
  const isFeatured = base.id === FEATURED_ANIME_ID;
  return {
    ...base,
    cover: isFeatured ? posterImg : base.cover,
    banner: isFeatured ? bannerImg : base.banner,
    studios: isFeatured ? ["Madhouse"] : ["Estúdio Hikari"],
    duration: 24,
    originSource: "MANGA",
    rating: "14+",
    characters: DEFAULT_CHARACTERS,
    staff: DEFAULT_STAFF,
    recommendations: FALLBACK_ANIMES.filter((item) => item.id !== base.id).slice(0, 6),
    seasons: [
      {
        id: `${base.id}-s1`,
        number: 1,
        title: "Temporada 1",
        episodes: Array.from({ length: Math.min(base.episodesCount ?? 12, 6) }).map(
          (_, idx) => ({
            id: `${base.id}-ep-${idx + 1}`,
            number: idx + 1,
            title: `Episódio ${idx + 1}`,
            duration: "24 min",
            published: true,
            audio: idx % 2 === 0 ? "sub" : "dub",
          }),
        ),
      },
    ],
  };
});

export function getAnimeById(id: string): Anime {
  return CATALOG_ANIMES.find((a) => a.id === id) ?? CATALOG_ANIMES.find((a) => a.id === FEATURED_ANIME_ID) ?? CATALOG_ANIMES[0];
}

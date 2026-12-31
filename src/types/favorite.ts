import { z } from "zod";

export const favoriteTargetTypeSchema = z.enum([
  "anime",
  "character",
  "studio",
  "company",
  "person",
]);

export type FavoriteTargetType = z.infer<typeof favoriteTargetTypeSchema>;

export const addFavoriteSchema = z.object({
  targetType: favoriteTargetTypeSchema,
  targetId: z.string().min(1),
  animeSnapshot: z
    .object({
      title: z.string().optional(),
      titleRomaji: z.string().nullable().optional(),
      titleEnglish: z.string().nullable().optional(),
      titleNative: z.string().nullable().optional(),
      cover: z.string().nullable().optional(),
      banner: z.string().nullable().optional(),
      synopsis: z.string().nullable().optional(),
      format: z.string().nullable().optional(),
      year: z.number().nullable().optional(),
      episodesCount: z.number().nullable().optional(),
      status: z.string().nullable().optional(),
      anilistId: z.number().nullable().optional(),
      malId: z.number().nullable().optional(),
      kitsuId: z.number().nullable().optional(),
      serverCatalogId: z.string().nullable().optional(),
      duplicateOfId: z.string().nullable().optional(),
      isDubbed: z.boolean().nullable().optional(),
    })
    .nullable()
    .optional(),
  characterSnapshot: z
    .object({
      name: z.string().optional(),
      nativeName: z.string().nullable().optional(),
      imageUrl: z.string().nullable().optional(),
      description: z.string().nullable().optional(),
    })
    .nullable()
    .optional(),
  studioSnapshot: z
    .object({
      name: z.string().optional(),
      logoUrl: z.string().nullable().optional(),
      establishedYear: z.number().nullable().optional(),
      description: z.string().nullable().optional(),
    })
    .nullable()
    .optional(),
  personSnapshot: z
    .object({
      name: z.string().optional(),
      nativeName: z.string().nullable().optional(),
      imageUrl: z.string().nullable().optional(),
      biography: z.string().nullable().optional(),
      primaryOccupation: z.string().nullable().optional(),
    })
    .nullable()
    .optional(),
});

export const removeFavoriteSchema = z.object({
  targetType: favoriteTargetTypeSchema,
  targetId: z.string().min(1),
});

export const reorderFavoritesSchema = z.object({
  targetType: favoriteTargetTypeSchema,
  orderedIds: z.array(z.string()),
});

export const getFavoritesSchema = z.object({
  userId: z.string().optional(),
  targetType: favoriteTargetTypeSchema.optional(),
});

export interface ProfileFavoriteItem {
  id: string;
  userId: string;
  targetType: FavoriteTargetType;
  targetId: string;
  title: string;
  nativeTitle?: string | null;
  subtitle?: string | null;
  description?: string | null;
  image?: string | null;
  position: number;
  createdAt: string;
}

export interface ProfileFavoritesGrouped {
  anime: ProfileFavoriteItem[];
  character: ProfileFavoriteItem[];
  studio: ProfileFavoriteItem[];
  company: ProfileFavoriteItem[];
  person: ProfileFavoriteItem[];
}

export interface ProfileFavoritesResponse {
  items: ProfileFavoriteItem[];
  grouped: ProfileFavoritesGrouped;
}

import { z } from "zod";

export type TrackingStatus =
  | "watching"
  | "completed"
  | "planning"
  | "on_hold"
  | "dropped";

export interface ProfileTrackingItem {
  id: string;
  userId: string;
  animeId: string;
  status: TrackingStatus;
  progress: number;
  score?: number | null;
  notes?: string | null;
  updatedAt: string;
  createdAt: string;
}

export const animeSnapshotSchema = z
  .object({
    id: z.string().optional(),
    title: z.string().optional(),
    titleEn: z.string().nullable().optional(),
    titleJa: z.string().nullable().optional(),
    cover: z.string().nullable().optional(),
    poster: z.string().nullable().optional(),
    banner: z.string().nullable().optional(),
    episodesCount: z.number().nullable().optional(),
    year: z.number().nullable().optional(),
    type: z.string().nullable().optional(),
    format: z.string().nullable().optional(),
    status: z.string().nullable().optional(),
    isDubbed: z.boolean().optional(),
    slug: z.string().nullable().optional(),
  })
  .passthrough();

export type AnimeSnapshot = z.infer<typeof animeSnapshotSchema>;


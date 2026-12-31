import { z } from "zod";
import { animeSnapshotSchema } from "@/types/profile-tracking";

export const startEpisodeSessionSchema = z.object({
  animeId: z.string().min(1),
  episodeId: z.string().min(1),
  episodeNumber: z.number().int().min(0),
  duration: z.number().finite().positive().nullable().optional(),
  animeSnapshot: animeSnapshotSchema.optional(),
});

export type StartEpisodeSessionInput = z.infer<typeof startEpisodeSessionSchema>;

export interface StartEpisodeSessionResponse {
  animeId: string;
  playbackSessionId: string;
  currentTime: number;
  duration: number | null;
  accumulatedTime: number;
  autoCompleteSuppressed: boolean;
}

export const heartbeatEpisodeProgressSchema = z.object({
  animeId: z.string().min(1),
  episodeId: z.string().min(1),
  playbackSessionId: z.string().min(1),
  currentTime: z.number().finite().min(0),
  duration: z.number().finite().positive().nullable().optional(),
  deltaMs: z.number().finite().min(0).nullable().optional(),
  isPlaying: z.boolean().optional(),
  isBuffering: z.boolean().optional(),
  isSeeking: z.boolean().optional(),
});

export type HeartbeatEpisodeProgressInput = z.infer<
  typeof heartbeatEpisodeProgressSchema
>;

export interface HeartbeatEpisodeProgressResponse {
  success: boolean;
  animeId: string;
  currentTime: number;
  duration: number | null;
  accumulatedTime: number;
  completed: boolean;
  episodesWatched?: number;
}

export const getEpisodeProgressSchema = z.object({
  animeId: z.string().min(1),
  episodeId: z.string().min(1),
});

export type GetEpisodeProgressInput = z.infer<typeof getEpisodeProgressSchema>;

export interface EpisodeProgressRecord {
  userId: string;
  animeId: string;
  episodeId: string;
  episodeNumber: number;
  currentTime: number;
  duration: number | null;
  accumulatedTime: number;
  accumulatedRemainderMs: number;
  autoCompleteSuppressed: boolean;
  playbackSessionId: string | null;
  isWatched: boolean;
  updatedAt: string;
}

export const clearEpisodeProgressSchema = z.object({
  animeId: z.string().min(1),
  episodeId: z.string().min(1),
});

export type ClearEpisodeProgressInput = z.infer<
  typeof clearEpisodeProgressSchema
>;

export interface ClearEpisodeProgressResponse {
  success: boolean;
  cleared: boolean;
  episodeId: string;
}

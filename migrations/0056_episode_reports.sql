-- HIKARI: Relatos públicos de problemas em episódios
-- Migration 0056: Cria tabela episode_report para análise administrativa
-- Sem vínculo destrutivo com catalog_episode/episode_sources e sem alterações automáticas de reprodução.

CREATE TABLE IF NOT EXISTS "episode_report" (
  "id" TEXT PRIMARY KEY,
  "animeId" TEXT NOT NULL,
  "internalAnimeId" TEXT,
  "animeTitle" TEXT,
  "episodeId" TEXT,
  "episodeNumber" INTEGER NOT NULL,
  "hikariPlayerEpisodeId" TEXT,
  "episodeKey" TEXT NOT NULL,
  "reason" TEXT NOT NULL,
  "description" TEXT,
  "reporterUserId" TEXT,
  "reporterKey" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "adminNotes" TEXT,
  "resolvedBy" TEXT,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS "idx_episode_report_status_created"
  ON "episode_report" ("status", "createdAt" DESC);

CREATE INDEX IF NOT EXISTS "idx_episode_report_anime_ep"
  ON "episode_report" ("animeId", "episodeNumber");

CREATE INDEX IF NOT EXISTS "idx_episode_report_dedup_window"
  ON "episode_report" ("reporterKey", "episodeKey", "reason", "createdAt" DESC);

CREATE INDEX IF NOT EXISTS "idx_episode_report_hikari_player_id"
  ON "episode_report" ("hikariPlayerEpisodeId")
  WHERE "hikariPlayerEpisodeId" IS NOT NULL;

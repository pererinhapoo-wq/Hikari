-- HIKARI ADMIN: tabelas de denúncias administrativas.
-- Sem foreign keys para bancos externos: usuários e episódios permanecem
-- em bancos separados, e seus IDs são referências lógicas preservadas.

CREATE TABLE IF NOT EXISTS "profile_report" (
  "id" TEXT PRIMARY KEY,
  "reporterUserId" TEXT NOT NULL,
  "reportedUserId" TEXT NOT NULL,
  "reason" TEXT NOT NULL,
  "description" TEXT,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "adminNotes" TEXT,
  "resolvedBy" TEXT,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS "idx_profile_report_reported_user"
  ON "profile_report" ("reportedUserId");
CREATE INDEX IF NOT EXISTS "idx_profile_report_status"
  ON "profile_report" ("status");
CREATE INDEX IF NOT EXISTS "idx_profile_report_created"
  ON "profile_report" ("createdAt" DESC);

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

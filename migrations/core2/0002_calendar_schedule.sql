-- HIKARI CORE 2 — Migration Seletiva 0002: Calendário, Episódios de Hoje e Estado de Sincronização
-- Desacoplada de catalog_anime: NÃO exige catálogo completo no CORE 2.
-- Metadados de anime (título, capa, banner, gêneros, status, visibilidade) vêm do Turso.

CREATE TABLE IF NOT EXISTS "catalog_airing_schedule" (
  "id" text NOT NULL PRIMARY KEY,
  "anilistId" integer NOT NULL,
  "animeId" text NOT NULL,
  "episode" integer NOT NULL,
  "airingAt" timestamptz NOT NULL,
  "timeUntilAiring" integer,
  "createdAt" timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "catalog_airing_schedule_anilist_ep_key" UNIQUE ("anilistId", "episode")
);

CREATE INDEX IF NOT EXISTS "idx_catalog_airing_schedule_airingAt"
  ON "catalog_airing_schedule" ("airingAt");

CREATE INDEX IF NOT EXISTS "idx_catalog_airing_schedule_animeId"
  ON "catalog_airing_schedule" ("animeId");

CREATE INDEX IF NOT EXISTS "idx_catalog_airing_schedule_anilistId"
  ON "catalog_airing_schedule" ("anilistId");

CREATE TABLE IF NOT EXISTS "catalog_weekly_recurrence" (
  "id" text NOT NULL PRIMARY KEY,
  "animeId" text NOT NULL,
  "dayOfWeek" smallint NOT NULL CHECK ("dayOfWeek" >= 0 AND "dayOfWeek" <= 6),
  "timezone" text NOT NULL DEFAULT 'America/Sao_Paulo',
  "active" boolean NOT NULL DEFAULT true,
  "createdAt" timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "catalog_weekly_recurrence_anime_day_key" UNIQUE ("animeId", "dayOfWeek")
);

CREATE INDEX IF NOT EXISTS "idx_catalog_weekly_recurrence_active_day"
  ON "catalog_weekly_recurrence" ("active", "dayOfWeek");

CREATE INDEX IF NOT EXISTS "idx_catalog_weekly_recurrence_animeId"
  ON "catalog_weekly_recurrence" ("animeId");

-- Estado de sincronização da AniList e configurações operacionais (anilist_sync_*)
CREATE TABLE IF NOT EXISTS "admin_settings" (
  "key" varchar(128) PRIMARY KEY,
  "value" text NOT NULL,
  "createdAt" timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);

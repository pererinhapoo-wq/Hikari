-- HIKARI ADMIN (Etapa 1): Schema isolado do catálogo administrativo
-- Migration 0002: Tabelas catalog_season e catalog_episode com FKs, constraints e índices

CREATE TABLE IF NOT EXISTS "catalog_season" (
  "animeId" text NOT NULL
    REFERENCES "catalog_anime" ("id")
    ON DELETE CASCADE,
  "number" integer NOT NULL,
  "title" text,
  "position" integer NOT NULL DEFAULT 0,
  "createdAt" timestamptz NOT NULL DEFAULT current_timestamp,
  PRIMARY KEY ("animeId", "number")
);

CREATE INDEX IF NOT EXISTS "catalog_season_anime_position_idx"
  ON "catalog_season" ("animeId", "position");

CREATE TABLE IF NOT EXISTS "catalog_episode" (
  "id" text NOT NULL PRIMARY KEY,
  "animeId" text NOT NULL
    REFERENCES "catalog_anime" ("id")
    ON DELETE CASCADE,
  "seasonNumber" integer NOT NULL DEFAULT 1,
  "number" integer NOT NULL,
  "title" text,
  "thumbnail" text,
  "duration" text,
  "synopsis" text,
  "videoUrl" text,
  "videoUrl2" text,
  "videoUrl3" text,
  "videoUrl4" text,
  "videoUrl5" text,
  "hikari_player_episode_id" text,
  "audio" text,
  "opening_start_seconds" integer,
  "opening_end_seconds" integer,
  "badge_lancamento" boolean NOT NULL DEFAULT false,
  "badge_novo" boolean NOT NULL DEFAULT false,
  "badge_final" boolean NOT NULL DEFAULT false,
  "authorId" text,
  "published" boolean NOT NULL DEFAULT true,
  "publishedAt" timestamptz DEFAULT current_timestamp,
  "createdAt" timestamptz NOT NULL DEFAULT current_timestamp,
  "updatedAt" timestamptz NOT NULL DEFAULT current_timestamp,
  CONSTRAINT "catalog_episode_anime_season_number_key"
    UNIQUE ("animeId", "seasonNumber", "number"),
  CONSTRAINT "catalog_episode_audio_check"
    CHECK ("audio" IS NULL OR "audio" IN ('sub', 'dub'))
);

CREATE INDEX IF NOT EXISTS "catalog_episode_animeId_idx"
  ON "catalog_episode" ("animeId");

CREATE INDEX IF NOT EXISTS "catalog_episode_published_recent_idx"
  ON "catalog_episode" ("published", "publishedAt" DESC, "createdAt" DESC);

CREATE INDEX IF NOT EXISTS "catalog_episode_author_idx"
  ON "catalog_episode" ("authorId")
  WHERE "authorId" IS NOT NULL;

-- HIKARI CORE 2 — Migration Seletiva 0003: Persistência Mínima de Episódios Recentes
-- Armazena somente identificação mínima para preservar IDs do Hikari Player e thumbnail.
-- NÃO inclui FK para catalog_anime, URLs de vídeo, fontes de reprodução ou legendas.

CREATE TABLE IF NOT EXISTS "catalog_episode" (
  "id" text NOT NULL PRIMARY KEY,
  "animeId" text NOT NULL,
  "seasonNumber" integer NOT NULL DEFAULT 1 CHECK ("seasonNumber" >= 1),
  "number" integer NOT NULL CHECK ("number" >= 0),
  "audio" text CHECK ("audio" IS NULL OR "audio" IN ('sub', 'dub')),
  "hikari_player_episode_id" text,
  "thumbnail" text,
  "published" boolean NOT NULL DEFAULT true,
  "publishedAt" timestamptz,
  "sync_source" text,
  "synced_at" timestamptz,
  "createdAt" timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Evita duplicação lógica por (animeId, seasonNumber, number, áudio) preservando registros existentes.
CREATE UNIQUE INDEX IF NOT EXISTS "idx_catalog_episode_core2_identity_uidx"
  ON "catalog_episode" ("animeId", "seasonNumber", "number", COALESCE("audio", ''));

CREATE INDEX IF NOT EXISTS "idx_catalog_episode_core2_anime_id"
  ON "catalog_episode" ("animeId");

CREATE INDEX IF NOT EXISTS "idx_catalog_episode_core2_recent"
  ON "catalog_episode" ("published", "publishedAt" DESC NULLS LAST, "updatedAt" DESC NULLS LAST);

CREATE INDEX IF NOT EXISTS "idx_catalog_episode_core2_player_id"
  ON "catalog_episode" ("hikari_player_episode_id")
  WHERE "hikari_player_episode_id" IS NOT NULL AND BTRIM("hikari_player_episode_id") <> '';

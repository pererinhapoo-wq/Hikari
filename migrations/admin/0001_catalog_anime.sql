-- HIKARI ADMIN (Etapa 1): Schema isolado do catálogo administrativo
-- Migration 0001: Extensão pg_trgm e tabela catalog_anime com todas as colunas e índices operacionais

CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE TABLE IF NOT EXISTS "catalog_anime" (
  "id" text NOT NULL PRIMARY KEY,
  "title" text NOT NULL,
  "anilistId" integer UNIQUE,
  "malId" integer UNIQUE,
  "kitsuId" integer UNIQUE,
  "titleRomaji" text,
  "titleEnglish" text,
  "titleNative" text,
  "cover" text,
  "banner" text,
  "synopsis" text,
  "format" text,
  "status" text,
  "episodesCount" integer,
  "year" integer,
  "season" text,
  "genres" text[] NOT NULL DEFAULT '{}',
  "trailerId" text,
  "title_norm" text,
  "search_blob" text,
  "hidden" boolean NOT NULL DEFAULT false,
  "score" integer,
  "popularity" integer,
  "trending" integer,
  "manual_fields" text[] NOT NULL DEFAULT '{}',
  "archived_at" timestamptz,
  "episode_history" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "country_of_origin" text,
  "duplicate_of_id" text,
  "show_in_recent" boolean NOT NULL DEFAULT true,
  "createdAt" timestamptz NOT NULL DEFAULT current_timestamp,
  "updatedAt" timestamptz NOT NULL DEFAULT current_timestamp
);

CREATE INDEX IF NOT EXISTS "catalog_anime_anilist_idx"
  ON "catalog_anime" ("anilistId")
  WHERE "anilistId" IS NOT NULL;

CREATE INDEX IF NOT EXISTS "catalog_anime_mal_idx"
  ON "catalog_anime" ("malId")
  WHERE "malId" IS NOT NULL;

CREATE INDEX IF NOT EXISTS "catalog_anime_kitsu_idx"
  ON "catalog_anime" ("kitsuId")
  WHERE "kitsuId" IS NOT NULL;

CREATE INDEX IF NOT EXISTS "catalog_anime_title_norm_idx"
  ON "catalog_anime" ("title_norm");

CREATE INDEX IF NOT EXISTS "catalog_anime_search_blob_trgm_idx"
  ON "catalog_anime" USING gin ("search_blob" gin_trgm_ops);

CREATE INDEX IF NOT EXISTS "idx_catalog_anime_hidden"
  ON "catalog_anime" ("hidden");

CREATE INDEX IF NOT EXISTS "idx_catalog_anime_popularity"
  ON "catalog_anime" ("popularity" DESC NULLS LAST);

CREATE INDEX IF NOT EXISTS "idx_catalog_anime_trending"
  ON "catalog_anime" ("trending" DESC NULLS LAST);

CREATE INDEX IF NOT EXISTS "idx_catalog_anime_score"
  ON "catalog_anime" ("score" DESC NULLS LAST);

CREATE INDEX IF NOT EXISTS "idx_catalog_anime_season_year"
  ON "catalog_anime" ("season", "year");

CREATE INDEX IF NOT EXISTS "catalog_anime_active_idx"
  ON "catalog_anime" ("archived_at")
  WHERE "archived_at" IS NULL;

CREATE INDEX IF NOT EXISTS "idx_catalog_anime_active_titles_lookup"
  ON "catalog_anime" (lower(btrim("title")))
  WHERE "archived_at" IS NULL;

CREATE INDEX IF NOT EXISTS "catalog_anime_country_of_origin_idx"
  ON "catalog_anime" ("country_of_origin")
  WHERE "country_of_origin" IS NOT NULL;

CREATE INDEX IF NOT EXISTS "catalog_anime_duplicate_of_id_idx"
  ON "catalog_anime" ("duplicate_of_id")
  WHERE "duplicate_of_id" IS NOT NULL;

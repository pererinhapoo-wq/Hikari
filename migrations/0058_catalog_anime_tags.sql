-- HIKARI Catálogo Próprio
-- Adiciona coluna persistente de tags em "catalog_anime" para exibição e sincronização local
-- sem depender de consultas externas à AniList.

ALTER TABLE "catalog_anime"
  ADD COLUMN IF NOT EXISTS "tags" text[] NOT NULL DEFAULT '{}'::text[];

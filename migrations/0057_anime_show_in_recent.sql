-- Migration: Add show_in_recent to catalog_anime
ALTER TABLE "catalog_anime" ADD COLUMN IF NOT EXISTS "show_in_recent" BOOLEAN NOT NULL DEFAULT true;

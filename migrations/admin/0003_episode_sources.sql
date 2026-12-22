-- HIKARI ADMIN (Etapa 1): Schema isolado do catálogo administrativo
-- Migration 0003: Tabela episode_sources com colunas duráveis, paths e índice único parcial por url_path

CREATE TABLE IF NOT EXISTS "episode_sources" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "episode_id" text NOT NULL,
  "provider" text NOT NULL,
  "external_id" text NOT NULL DEFAULT '',
  "lang" text NOT NULL DEFAULT 'sub',
  "quality" text,
  "priority" integer NOT NULL DEFAULT 0,
  "status" text NOT NULL DEFAULT 'active',
  "fail_count" integer NOT NULL DEFAULT 0,
  "last_checked_at" timestamptz,
  "name_path" text,
  "url_path" text,
  "img_url" text,
  "page_url" text,
  "direct_url" text,
  "resolved_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "episode_sources_ep"
  ON "episode_sources" ("episode_id", "priority");

CREATE INDEX IF NOT EXISTS "episode_sources_ep_lang_prio_idx"
  ON "episode_sources" ("episode_id", "lang", "priority", "created_at");

CREATE UNIQUE INDEX IF NOT EXISTS "episode_sources_ep_prov_lang_url_uidx"
  ON "episode_sources" ("episode_id", "provider", "lang", "url_path")
  WHERE "url_path" IS NOT NULL AND "url_path" <> '';

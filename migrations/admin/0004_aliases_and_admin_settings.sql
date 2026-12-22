-- HIKARI ADMIN (Etapa 1): Schema isolado do catálogo administrativo
-- Migration 0004: Tabelas catalog_anime_id_alias (com trigger anti-ciclo), anime_alias e admin_settings

CREATE TABLE IF NOT EXISTS "catalog_anime_id_alias" (
  "old_id" text NOT NULL PRIMARY KEY,
  "current_id" text,
  "anilist_id" integer,
  "mal_id" integer,
  "kitsu_id" integer,
  "title_norm" text,
  "format" text,
  "year" integer,
  "is_dubbed" boolean NOT NULL DEFAULT false,
  "episode_history" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "archived_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT current_timestamp,
  "updated_at" timestamptz NOT NULL DEFAULT current_timestamp,
  CHECK ("current_id" IS NULL OR "current_id" <> "old_id"),
  CONSTRAINT "catalog_anime_id_alias_old_id_nonempty_chk"
    CHECK (btrim("old_id") <> ''),
  CONSTRAINT "catalog_anime_id_alias_current_id_nonempty_chk"
    CHECK ("current_id" IS NULL OR btrim("current_id") <> '')
);

CREATE INDEX IF NOT EXISTS "idx_catalog_anime_id_alias_current_id"
  ON "catalog_anime_id_alias" ("current_id")
  WHERE "current_id" IS NOT NULL;

CREATE INDEX IF NOT EXISTS "idx_catalog_anime_id_alias_anilist_id"
  ON "catalog_anime_id_alias" ("anilist_id")
  WHERE "anilist_id" IS NOT NULL;

CREATE INDEX IF NOT EXISTS "idx_catalog_anime_id_alias_mal_id"
  ON "catalog_anime_id_alias" ("mal_id")
  WHERE "mal_id" IS NOT NULL;

CREATE INDEX IF NOT EXISTS "idx_catalog_anime_id_alias_kitsu_id"
  ON "catalog_anime_id_alias" ("kitsu_id")
  WHERE "kitsu_id" IS NOT NULL;

CREATE INDEX IF NOT EXISTS "idx_catalog_anime_id_alias_title_norm"
  ON "catalog_anime_id_alias" ("title_norm")
  WHERE "title_norm" IS NOT NULL;

CREATE INDEX IF NOT EXISTS "idx_catalog_anime_id_alias_anilist_dub"
  ON "catalog_anime_id_alias" ("anilist_id", "is_dubbed")
  WHERE "anilist_id" IS NOT NULL;

CREATE INDEX IF NOT EXISTS "idx_catalog_anime_id_alias_mal_dub"
  ON "catalog_anime_id_alias" ("mal_id", "is_dubbed")
  WHERE "mal_id" IS NOT NULL;

CREATE INDEX IF NOT EXISTS "idx_catalog_anime_id_alias_kitsu_dub"
  ON "catalog_anime_id_alias" ("kitsu_id", "is_dubbed")
  WHERE "kitsu_id" IS NOT NULL;

CREATE INDEX IF NOT EXISTS "idx_catalog_anime_id_alias_identity_attr"
  ON "catalog_anime_id_alias" ("title_norm", "format", "year", "is_dubbed")
  WHERE "title_norm" IS NOT NULL;

CREATE OR REPLACE FUNCTION prevent_catalog_anime_alias_cycle()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_cursor text;
  v_next text;
  v_steps integer := 0;
  v_visited text[] := ARRAY[NEW."old_id"];
BEGIN
  IF NEW."current_id" IS NULL THEN
    RETURN NEW;
  END IF;

  IF NEW."current_id" = NEW."old_id" THEN
    RAISE EXCEPTION 'Ciclo detectado em catalog_anime_id_alias: % aponta para si mesmo', NEW."old_id";
  END IF;

  v_cursor := NEW."current_id";

  WHILE v_cursor IS NOT NULL AND v_steps < 50 LOOP
    IF v_cursor = NEW."old_id" THEN
      RAISE EXCEPTION 'Ciclo detectado em catalog_anime_id_alias envolvendo % -> %', NEW."old_id", NEW."current_id";
    END IF;

    SELECT "current_id"
      INTO v_next
      FROM "catalog_anime_id_alias"
     WHERE "old_id" = v_cursor
     LIMIT 1;

    EXIT WHEN NOT FOUND OR v_next IS NULL;

    IF v_next = NEW."old_id" OR v_next = ANY(v_visited) THEN
      RAISE EXCEPTION 'Ciclo multi-hop detectado em catalog_anime_id_alias para % -> %', NEW."old_id", NEW."current_id";
    END IF;

    v_visited := array_append(v_visited, v_next);
    v_cursor := v_next;
    v_steps := v_steps + 1;
  END LOOP;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS "trg_prevent_catalog_anime_alias_cycle" ON "catalog_anime_id_alias";

CREATE TRIGGER "trg_prevent_catalog_anime_alias_cycle"
BEFORE INSERT OR UPDATE OF "old_id", "current_id" ON "catalog_anime_id_alias"
FOR EACH ROW
EXECUTE FUNCTION prevent_catalog_anime_alias_cycle();

CREATE TABLE IF NOT EXISTS "anime_alias" (
  "anime_id" text NOT NULL
    REFERENCES "catalog_anime" ("id")
    ON DELETE CASCADE,
  "alias" text NOT NULL,
  "alias_norm" text NOT NULL,
  PRIMARY KEY ("anime_id", "alias_norm")
);

CREATE INDEX IF NOT EXISTS "anime_alias_norm_idx"
  ON "anime_alias" ("alias_norm");

CREATE TABLE IF NOT EXISTS "admin_settings" (
  "key" varchar(128) PRIMARY KEY,
  "value" text NOT NULL,
  "createdAt" timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP
);

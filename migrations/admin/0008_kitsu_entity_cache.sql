-- Cache persistente das respostas Kitsu usadas pelo Admin.
-- Aplicar somente no PostgreSQL Admin, após aprovação operacional.
CREATE TABLE IF NOT EXISTS "admin_kitsu_entity_cache" (
  "kitsu_id" BIGINT PRIMARY KEY,
  "payload" JSONB NOT NULL,
  "fetched_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS "admin_kitsu_entity_cache_fetched_at_idx"
  ON "admin_kitsu_entity_cache" ("fetched_at" DESC);

-- Um único importador Kitsu por vez entre todas as instâncias do Worker.
CREATE TABLE IF NOT EXISTS "admin_kitsu_api_gate" (
  "id" SMALLINT PRIMARY KEY CHECK ("id" = 1),
  "lease_token" UUID,
  "lease_until" TIMESTAMPTZ,
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

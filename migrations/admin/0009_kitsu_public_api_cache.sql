-- Cache compartilhado e controle global de quota da API pública Kitsu.
-- Aplicar somente no PostgreSQL Admin; não altera tabelas do catálogo existente.
CREATE TABLE IF NOT EXISTS "hikari_kitsu_api_cache" (
  "cache_key" TEXT PRIMARY KEY,
  "payload" JSONB NOT NULL,
  "fetched_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS "hikari_kitsu_api_cache_fetched_at_idx"
  ON "hikari_kitsu_api_cache" ("fetched_at" DESC);

CREATE TABLE IF NOT EXISTS "hikari_kitsu_api_control" (
  "id" SMALLINT PRIMARY KEY CHECK ("id" = 1),
  "lease_token" UUID,
  "lease_until" TIMESTAMPTZ,
  "next_request_at" TIMESTAMPTZ,
  "cooldown_until" TIMESTAMPTZ,
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE "hikari_kitsu_api_cache" IS
  'Cache compartilhado de respostas públicas Kitsu consumidas pelo site Hikari via TanStack Start.';
COMMENT ON TABLE "hikari_kitsu_api_control" IS
  'Controle global de intervalo, lease e cooldown 429 das chamadas públicas Kitsu do site.';

-- Migration aditiva para o banco Hikari OPERATIONS (DATABASE_URL_OPERATIONS).
-- Cria somente a tabela autônoma admin_settings (sem FKs para user/CORE).
-- NÃO remove, trunca nem altera tabelas existentes no CORE.
-- Tabelas notification e user_block permanecem no CORE devido às FKs para user(id)
-- e transações atômicas com core_social_outbox_events.

CREATE TABLE IF NOT EXISTS "admin_settings" (
  "key" varchar(128) PRIMARY KEY,
  "value" text NOT NULL,
  "createdAt" timestamp DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "updatedAt" timestamp DEFAULT CURRENT_TIMESTAMP NOT NULL
);

-- Migração idempotente de dados (executar manualmente via ETL/COPY após validar acesso ao banco OPERATIONS):
-- INSERT INTO "admin_settings" ("key", "value", "createdAt", "updatedAt")
-- VALUES ($1, $2, $3, $4)
-- ON CONFLICT ("key") DO UPDATE
--   SET "value" = EXCLUDED."value",
--       "updatedAt" = EXCLUDED."updatedAt"
-- WHERE "admin_settings"."updatedAt" < EXCLUDED."updatedAt";

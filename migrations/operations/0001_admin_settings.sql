-- Migration aditiva para o banco Hikari OPERATIONS (DATABASE_URL_OPERATIONS).
-- Cria somente a tabela autônoma admin_settings (sem FKs para user/CORE).
-- NÃO remove, trunca nem altera tabelas existentes no CORE.
-- A tabela notification é criada separadamente em 0002_notifications.sql, sem FK para CORE.
-- user_block e core_social_outbox_events continuam no CORE por sua transação atômica.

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

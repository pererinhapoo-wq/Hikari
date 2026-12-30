-- HIKARI OPERATIONS: notifications sem FK para CORE/CORE2.
-- A migration cria a estrutura de destino; o backfill deve ser executado separadamente,
-- após validar acesso ao banco e antes de trocar o runtime.
CREATE TABLE IF NOT EXISTS "notification" (
  "id" text PRIMARY KEY,
  "userId" text NOT NULL,
  "actorId" text,
  "type" text NOT NULL,
  "message" text NOT NULL,
  "dedupKey" text UNIQUE,
  "read" boolean NOT NULL DEFAULT false,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "commentId" text,
  "animeId" text,
  "episodeId" text
);
CREATE INDEX IF NOT EXISTS "notification_user_created_idx"
  ON "notification" ("userId", "createdAt" DESC, "id" DESC);
CREATE INDEX IF NOT EXISTS "notification_user_unread_idx"
  ON "notification" ("userId", "createdAt" DESC)
  WHERE "read" = false;
CREATE INDEX IF NOT EXISTS "notification_actor_idx"
  ON "notification" ("actorId", "createdAt" DESC);

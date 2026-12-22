CREATE TABLE IF NOT EXISTS "catalog_anime_recent_badges" (
  "key" text PRIMARY KEY,
  "value" text NOT NULL,
  "createdAt" timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);

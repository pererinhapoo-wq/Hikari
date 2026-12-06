-- HIKARI COMMENTS DB (0004)
-- Ephemeral per-room typing presence without cross-DB user FK.

create table if not exists "comment_typing" (
  "animeId" text not null,
  "episodeId" text not null,
  "userId" text not null,
  "expiresAt" timestamptz not null,
  "updatedAt" timestamptz not null default CURRENT_TIMESTAMP,
  primary key ("animeId", "episodeId", "userId")
);

create index if not exists "comment_typing_room_expires_idx"
  on "comment_typing" ("animeId", "episodeId", "expiresAt");

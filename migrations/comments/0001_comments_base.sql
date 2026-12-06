-- HIKARI COMMENTS DB (0001)
-- Separated comments table preserving intra-DB parent reply FK without cross-DB user FK.

create table if not exists "comment" (
  "id" text primary key,
  "userId" text not null,
  "animeId" text not null,
  "episodeId" text not null,
  "content" text not null,
  "parentId" text
    references "comment" ("id") on delete cascade,
  "isSpoiler" boolean not null default false,
  "imageUrl" text,
  "createdAt" timestamptz default CURRENT_TIMESTAMP not null,
  "updatedAt" timestamptz default CURRENT_TIMESTAMP not null
);

create index if not exists "comment_episode_idx"
  on "comment" ("animeId", "episodeId", "createdAt");

create index if not exists "comment_user_idx"
  on "comment" ("userId");

create index if not exists "comment_parent_idx"
  on "comment" ("parentId");

create index if not exists "comment_image_idx"
  on "comment" ("imageUrl");

create index if not exists "comment_user_created_id_idx"
  on "comment" ("userId", "createdAt" desc, "id" desc);

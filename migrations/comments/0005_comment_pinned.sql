-- HIKARI COMMENTS DB (0005)
-- Pinned comment per anime and episode with cascade on comment deletion.

create table if not exists "comment_pinned" (
  "animeId" text not null,
  "episodeId" text not null,
  "commentId" text not null
    references "comment" ("id") on delete cascade,
  "pinnedBy" text not null,
  "pinnedAt" timestamptz default CURRENT_TIMESTAMP not null,
  primary key ("animeId", "episodeId")
);

create index if not exists "comment_pinned_comment_idx"
  on "comment_pinned" ("commentId");

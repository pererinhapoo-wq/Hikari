-- HIKARI COMMENTS DB (0002)
-- Separated comment_like table preserving intra-DB comment FK without cross-DB user FK.

create table if not exists "comment_like" (
  "id" text primary key,
  "commentId" text not null
    references "comment" ("id") on delete cascade,
  "userId" text not null,
  "type" text not null default 'like',
  "createdAt" timestamptz default CURRENT_TIMESTAMP not null,

  constraint "comment_like_unique"
    unique ("commentId", "userId")
);

create index if not exists "comment_like_comment_idx"
  on "comment_like" ("commentId");

create index if not exists "comment_like_user_idx"
  on "comment_like" ("userId");

create index if not exists "comment_like_type_idx"
  on "comment_like" ("commentId", "type");

-- HIKARI SOCIAL MIGRATION 0001: user_follow and user_follow_request
-- Independent social schema tables (no foreign keys to CORE user table).

create table if not exists "user_follow" (
  "followerId" text not null,
  "followingId" text not null,
  "createdAt" timestamptz default CURRENT_TIMESTAMP not null,

  primary key (
    "followerId",
    "followingId"
  ),

  check (
    "followerId" <> "followingId"
  )
);

create index if not exists "user_follow_followerId_idx"
  on "user_follow" ("followerId");

create index if not exists "user_follow_followingId_idx"
  on "user_follow" ("followingId");

create table if not exists "user_follow_request" (
  "requesterId" text not null,
  "targetId" text not null,
  "status" text not null default 'pending'
    check ("status" in ('pending', 'rejected')),
  "createdAt" timestamptz not null default current_timestamp,
  "updatedAt" timestamptz not null default current_timestamp,

  primary key ("requesterId", "targetId"),

  check ("requesterId" <> "targetId")
);

create index if not exists "user_follow_request_target_idx"
  on "user_follow_request" ("targetId", "status");

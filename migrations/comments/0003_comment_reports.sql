-- HIKARI COMMENTS DB (0003)
-- Separated comment_report table preserving intra-DB comment FK without cross-DB user/resolver FKs.

create table if not exists "comment_report" (
  "id" text primary key,
  "commentId" text not null
    references "comment" ("id") on delete cascade,
  "userId" text not null,
  "reason" text not null,
  "status" text not null default 'pending',
  "resolvedAt" timestamptz,
  "resolvedBy" text,
  "createdAt" timestamptz default CURRENT_TIMESTAMP not null,

  constraint "comment_report_unique"
    unique ("commentId", "userId")
);

create index if not exists "comment_report_status_idx"
  on "comment_report" ("status");

create index if not exists "comment_report_comment_idx"
  on "comment_report" ("commentId");

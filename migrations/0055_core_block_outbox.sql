-- HIKARI CORE MIGRATION 0055: Durable CORE -> SOCIAL block outbox & monotonic block generations
-- Coordinates block actions across isolated CORE (DATABASE_URL) and SOCIAL (DATABASE_URL_SOCIAL) databases
-- without distributed 2PC transactions or writing directly into SOCIAL during CORE transactions.

create table if not exists "user_block_generations" (
  "blockerId" text not null
    references "user" ("id")
    on delete cascade,
  "blockedId" text not null
    references "user" ("id")
    on delete cascade,
  "generation" bigint not null default 0
    check ("generation" >= 0),
  "active" boolean not null default false,
  "updatedAt" timestamptz not null default clock_timestamp(),
  primary key ("blockerId", "blockedId"),
  check ("blockerId" <> "blockedId")
);

create table if not exists "core_social_outbox_events" (
  "id" uuid primary key default gen_random_uuid(),
  "eventType" text not null
    check ("eventType" in ('user_blocked')),
  "blockerId" text not null
    references "user" ("id")
    on delete cascade,
  "blockedId" text not null
    references "user" ("id")
    on delete cascade,
  "blockOperationId" varchar(128) not null unique
    check (length(btrim("blockOperationId")) > 0),
  "blockGeneration" bigint not null
    check ("blockGeneration" >= 1),
  "payload" jsonb not null default '{}'::jsonb,
  "status" text not null default 'pending'
    check ("status" in ('pending', 'processing', 'processed', 'failed')),
  "attempts" integer not null default 0
    check ("attempts" >= 0),
  "lastError" text,
  "socialResult" jsonb,
  "createdAt" timestamptz not null default clock_timestamp(),
  "processedAt" timestamptz,
  "nextAttemptAt" timestamptz,
  "lockedAt" timestamptz,
  "leaseToken" uuid,
  check ("blockerId" <> "blockedId")
);

create index if not exists "core_social_outbox_events_pending_idx"
  on "core_social_outbox_events" ("status", "nextAttemptAt", "createdAt")
  where "status" in ('pending', 'failed');

create index if not exists "core_social_outbox_events_pair_idx"
  on "core_social_outbox_events" ("blockerId", "blockedId", "blockGeneration" desc);

create index if not exists "core_social_outbox_events_locked_idx"
  on "core_social_outbox_events" ("lockedAt")
  where "lockedAt" is not null;

create index if not exists "core_social_outbox_events_lease_idx"
  on "core_social_outbox_events" ("id", "leaseToken")
  where "status" = 'processing';

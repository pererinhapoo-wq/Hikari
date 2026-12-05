-- HIKARI SOCIAL MIGRATION 0002: social_outbox_events
-- Independent social schema outbox for reliable asynchronous notification dispatching to CORE.

create table if not exists "social_outbox_events" (
  "id" uuid primary key default gen_random_uuid(),
  "eventType" text not null
    check ("eventType" in (
      'new_follower',
      'follow_request',
      'follow_accept',
      'unfollow',
      'cancel_request',
      'follow_request_rejected'
    )),
  "actorId" text not null,
  "targetUserId" text not null,
  "dedupKey" text not null unique,
  "payload" jsonb not null default '{}'::jsonb,
  "status" text not null default 'pending'
    check ("status" in ('pending', 'processing', 'processed', 'failed')),
  "attempts" integer not null default 0,
  "lastError" text,
  "createdAt" timestamptz not null default now(),
  "processedAt" timestamptz,
  "nextAttemptAt" timestamptz,
  "lockedAt" timestamptz
);

-- Index for worker / cron recovering pending or retriable failed events ordered by time
create index if not exists "social_outbox_events_pending_idx"
  on "social_outbox_events" ("status", "nextAttemptAt", "createdAt")
  where "status" in ('pending', 'failed');

-- Index for ordering & checking active events by actor and target
create index if not exists "social_outbox_events_actor_target_idx"
  on "social_outbox_events" ("actorId", "targetUserId", "createdAt" desc);

-- Index for recovering abandoned locks (lockedAt older than threshold)
create index if not exists "social_outbox_events_locked_idx"
  on "social_outbox_events" ("lockedAt")
  where "lockedAt" is not null;

-- HIKARI SOCIAL MIGRATION 0003: social_ledger_events and integrity structures
-- Authoritative historical ledger tables (append-only ledger, aggregate versions, epochs, operations, manifests, checkpoints).

create table if not exists "social_epochs" (
  "epochId" varchar(64) primary key
    check (length(btrim("epochId")) > 0 and "epochId" = btrim("epochId")),
  "status" varchar(32) not null default 'active'
    check ("status" in ('transition', 'active', 'closed')),
  "startedAt" timestamptz not null default clock_timestamp(),
  "anchorHash" varchar(64) not null default '0000000000000000000000000000000000000000000000000000000000000000'
    check ("anchorHash" ~ '^[0-9a-f]{64}$')
);

create unique index if not exists "social_epochs_single_active_idx"
  on "social_epochs" ("status")
  where "status" = 'active';

create table if not exists "social_operations" (
  "operationId" varchar(128) primary key
    check (length(btrim("operationId")) > 0 and "operationId" = btrim("operationId")),
  "actorId" varchar(64) not null
    check (length(btrim("actorId")) > 0 and "actorId" = btrim("actorId")),
  "operationType" varchar(64) not null
    check (length(btrim("operationType")) > 0 and "operationType" = btrim("operationType")),
  "requestFingerprint" varchar(64) not null
    check ("requestFingerprint" ~ '^[0-9a-f]{64}$'),
  "status" varchar(32) not null default 'completed'
    check ("status" in ('completed', 'failed')),
  "resultSummary" jsonb not null default '{}'::jsonb,
  "createdAt" timestamptz not null default clock_timestamp(),
  "completedAt" timestamptz not null default clock_timestamp()
);

create index if not exists "social_operations_actor_idx"
  on "social_operations" ("actorId", "createdAt" desc);

create table if not exists "social_aggregate_versions" (
  "aggregateId" varchar(128) primary key
    check (length(btrim("aggregateId")) > 0 and "aggregateId" = btrim("aggregateId")),
  "currentVersion" integer not null default 0
    check ("currentVersion" >= 0),
  "updatedAt" timestamptz not null default clock_timestamp()
);

create table if not exists "social_ledger_events" (
  "id" bigserial primary key,
  "epochId" varchar(64) not null references "social_epochs"("epochId") on update restrict on delete restrict,
  "eventType" varchar(64) not null
    check (length(btrim("eventType")) > 0 and "eventType" = btrim("eventType")),
  "actorId" varchar(64) not null
    check (length(btrim("actorId")) > 0 and "actorId" = btrim("actorId")),
  "targetUserId" varchar(64) not null
    check (length(btrim("targetUserId")) > 0 and "targetUserId" = btrim("targetUserId")),
  "operationId" varchar(128) not null references "social_operations"("operationId") on update restrict on delete restrict,
  "aggregateId" varchar(128) not null references "social_aggregate_versions"("aggregateId") on update restrict on delete restrict,
  "aggregateVersion" integer not null
    check ("aggregateVersion" >= 1),
  "eventSeq" integer not null default 0
    check ("eventSeq" >= 0 and "eventSeq" <= 65535),
  "dedupKey" varchar(64) not null unique
    check ("dedupKey" ~ '^[0-9a-f]{64}$'),
  "payload" jsonb not null default '{}'::jsonb,
  "previousHash" varchar(64) not null
    check ("previousHash" ~ '^[0-9a-f]{64}$'),
  "eventHash" varchar(64) not null
    check ("eventHash" ~ '^[0-9a-f]{64}$'),
  "recordedAt" timestamptz not null default clock_timestamp(),

  constraint "social_ledger_events_agg_ver_seq_unique"
    unique ("aggregateId", "aggregateVersion", "eventSeq")
);

create index if not exists "social_ledger_events_aggregate_idx"
  on "social_ledger_events" ("aggregateId", "aggregateVersion", "eventSeq");

create index if not exists "social_ledger_events_operation_idx"
  on "social_ledger_events" ("operationId");

create index if not exists "social_ledger_events_epoch_idx"
  on "social_ledger_events" ("epochId");

create table if not exists "social_aggregate_manifests" (
  "aggregateId" varchar(128) primary key references "social_aggregate_versions"("aggregateId") on update restrict on delete restrict,
  "lastVersion" integer not null
    check ("lastVersion" >= 1),
  "lastEventSeq" integer not null
    check ("lastEventSeq" >= 0 and "lastEventSeq" <= 65535),
  "lastEventHash" varchar(64) not null
    check ("lastEventHash" ~ '^[0-9a-f]{64}$'),
  "epochId" varchar(64) not null references "social_epochs"("epochId") on update restrict on delete restrict,
  "updatedAt" timestamptz not null default clock_timestamp()
);

create table if not exists "social_checkpoints" (
  "checkpointId" bigserial primary key,
  "epochId" varchar(64) not null references "social_epochs"("epochId") on update restrict on delete restrict,
  "rootHash" varchar(64) not null
    check ("rootHash" ~ '^[0-9a-f]{64}$'),
  "aggregateCount" integer not null default 0
    check ("aggregateCount" >= 0),
  "maxEventId" bigint not null default 0
    check ("maxEventId" >= 0),
  "createdAt" timestamptz not null default clock_timestamp()
);

-- Monotonic block generation coordination replica in SOCIAL (never replaces CORE user_block truth)
create table if not exists "social_block_fences" (
  "blockerId" varchar(64) not null
    check (length(btrim("blockerId")) > 0 and "blockerId" = btrim("blockerId")),
  "blockedId" varchar(64) not null
    check (length(btrim("blockedId")) > 0 and "blockedId" = btrim("blockedId")),
  "lastProcessedGeneration" bigint not null default 0
    check ("lastProcessedGeneration" >= 0),
  "active" boolean not null default false,
  "lastBlockOperationId" varchar(128),
  "updatedAt" timestamptz not null default clock_timestamp(),
  primary key ("blockerId", "blockedId"),
  check ("blockerId" <> "blockedId")
);

-- Append-only enforcement on social_ledger_events (blocks UPDATE, DELETE, TRUNCATE even for owner role)
create or replace function prevent_social_ledger_mutation()
returns trigger as $$
begin
  raise exception 'social_ledger_events is strictly append-only (% is forbidden)', tg_op
    using errcode = '55000';
end;
$$ language plpgsql;

drop trigger if exists trg_social_ledger_events_append_only on "social_ledger_events";
create trigger trg_social_ledger_events_append_only
  before update or delete on "social_ledger_events"
  for each row execute function prevent_social_ledger_mutation();

drop trigger if exists trg_social_ledger_events_no_truncate on "social_ledger_events";
create trigger trg_social_ledger_events_no_truncate
  before truncate on "social_ledger_events"
  for each statement execute function prevent_social_ledger_mutation();

-- Minimal privileges on append-only table without assuming SECURITY DEFINER roles
revoke update, delete, truncate on table "social_ledger_events" from public;

do $$
declare
  v_role name;
begin
  for v_role in
    select rolname
    from pg_roles
    where rolname = current_user
       or rolname in ('neondb_owner', 'hikari_app', 'authenticated')
  loop
    execute format('revoke update, delete, truncate on table "social_ledger_events" from %I', v_role);
  end loop;
exception
  when undefined_table or insufficient_privilege or undefined_object then
    null;
end $$;

-- Seed default initial epoch if none exists (safeguarded against unique partial index conflicts)
INSERT INTO "social_epochs"
  ("epochId", "status", "startedAt", "anchorHash")
SELECT
  'epoch-1',
  'active',
  clock_timestamp(),
  '0000000000000000000000000000000000000000000000000000000000000000'
WHERE NOT EXISTS (
  SELECT 1 FROM "social_epochs"
)
ON CONFLICT ("epochId") DO NOTHING;

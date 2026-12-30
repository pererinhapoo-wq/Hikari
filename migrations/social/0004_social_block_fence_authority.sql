-- HIKARI SOCIAL MIGRATION 0004: make social_block_fences the authoritative block state
-- The current active block state lives in SOCIAL. Legacy CORE user_block is a backfill source only.

comment on table "social_block_fences" is
  'Authoritative active block state for Hikari SOCIAL. CORE user_block is retained only as a historical backfill source during cutover.';

comment on column "social_block_fences"."lastProcessedGeneration" is
  'Monotonic block generation processed by SOCIAL. Incremented on each new block after an unblock.';

comment on column "social_block_fences"."active" is
  'Authoritative current block state. All runtime visibility and interaction checks must use this flag.';

comment on column "social_block_fences"."lastBlockOperationId" is
  'SOCIAL ledger operation that completed the latest block cleanup; NULL means cleanup is pending or has not yet been reconciled.';

create index if not exists "social_block_fences_active_reverse_idx"
  on "social_block_fences" ("blockedId", "blockerId")
  where "active" = true;

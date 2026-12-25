--! Previous: sha1:d8e0a274546d3067b4a23a8c2c9c8554420dbc94
--! Hash: sha1:e6e2790c70dad54d5255ba78362e6f01a53210dd
--! Message: M16-08f index of automatic messages per phone number

--! no-transaction
-- M16-08f1, first step: the index the cap by number reads (src/platform/messaging/send.ts, numberCapHit). Built CONCURRENTLY, so
-- sends go on being written while it is built; it cannot run in a transaction or beside another statement, so this file is this
-- one statement. A failed or stopped build leaves an INVALID index of this name that `if not exists` skips; 000095 then refuses
-- to go on. The repair is by hand, outside a transaction:
--   drop index concurrently if exists inbound.message_attempt_recipient_recent;   then the statement below by hand, then `migrate` again
-- (once a second `migrate` has skipped the INVALID index, this file is recorded and does not run again by itself).
create index concurrently if not exists message_attempt_recipient_recent
  on inbound.message_attempt (tenant_id, recipient_hash, created_at) include (workflow_id, status)
  where workflow_id is not null;

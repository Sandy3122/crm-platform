--! Previous: sha1:c73b18350b45c691df8fda3ae6d235c61ec90a43
--! Hash: sha1:65c059d85562c2261b038d06aa82863749650bb5

-- Write the migration here. Expand/contract only (PADR-025).
--
-- M6-07 loop protection (PADR-051 `05d` 106-112 as amended by `05e` §12.1 points 1 and 2; A4 points (e) and (f)).
-- Expand only: four nullable columns, one index, one foreign key. Nothing is renamed, dropped, rewritten or
-- backfilled, so an older release keeps working unchanged while this is applied.
--
-- Lock order matters: `inbound.whatsapp_conversation` is updated on every inbound message, so its columns are added
-- FIRST and the foreign key that reads it is added afterwards. Adding the foreign key before the columns would take
-- SHARE ROW EXCLUSIVE and then UPGRADE the same lock to ACCESS EXCLUSIVE, which can deadlock with the send and
-- inbound paths (migration review, 2026-12-03).
set local lock_timeout = '5s';

-- 1. The circuit breaker's SOFT limit (`05e` §12.1 point 1: alert before the hard cap pauses the workflow).
--    Without a marker the soft limit would warn on every action, because the hourly count is a rolling window and
--    stays above the threshold. One timestamp per workflow makes it once an hour. `platform.workflow` already has a
--    table-level UPDATE grant for `crm_app` (000008), so no new grant is needed.
alter table platform.workflow add column if not exists soft_warned_at timestamptz;

-- 2. A conversation whose automated send was dropped by the cap is flagged for staff (`05e` §12.1 point 2:
--    "the conversation is flagged for staff"). The code is a fixed reason code, never free text, never a name.
--    The CHECK is added separately so that re-running this file over a dev database that already has the column
--    from an earlier draft still ends with the constraint in place (`add column if not exists ... check` would
--    skip it).
alter table inbound.whatsapp_conversation add column if not exists automation_flagged_at timestamptz;
alter table inbound.whatsapp_conversation add column if not exists automation_flag_code text;
alter table inbound.whatsapp_conversation
  drop constraint if exists whatsapp_conversation_automation_flag_code_check;
alter table inbound.whatsapp_conversation
  add constraint whatsapp_conversation_automation_flag_code_check
  check (automation_flag_code is null or automation_flag_code ~ '^[a-z0-9_]{1,64}$');
grant update (automation_flagged_at, automation_flag_code) on inbound.whatsapp_conversation to crm_app;

-- 3. The per-conversation cap on workflow message actions (`05e` §12.1 point 2: at most one automated message per
--    workflow per conversation per hour, at most 10 per conversation per day across all workflows). The counts are
--    read from the send attempts, which is where an automated send is already recorded, instead of a second counter
--    table that could disagree with them. Both columns are ids and hold no personal data: `recipient_hash` already
--    stands for the person, and the conversation id is a surrogate key.
--    `workflow_id` deliberately has NO foreign key: an attempt outlives the workflow row's archival, and `inbound`
--    must not be blocked by a `platform.workflow` lock. Tenant isolation comes from row-level security, as for every
--    other column of this table.
alter table inbound.message_attempt add column if not exists workflow_id uuid;
-- `wa_conversation_id`, not `conversation_id`: `inbound.whatsapp_conversation.conversation_id` already means
-- something else (the staff thread), and two columns of the same name meaning different records would be a trap.
alter table inbound.message_attempt add column if not exists wa_conversation_id uuid;

-- `on delete set null (wa_conversation_id)`, NOT the default NO ACTION: erasure (PADR-012,
-- `src/modules/contact/erasure.ts`) DELETES a person's `inbound.whatsapp_conversation` rows, and NO ACTION would
-- refuse that delete for every conversation that has a send attempt, rolling the whole erasure transaction back and
-- leaving the number behind (found by both reviews, 2026-12-03). The column list is required: a plain `set null`
-- would also null `tenant_id`, which is NOT NULL. Referential actions run as the table owner, so `crm_eraser` needs
-- no new grant. The attempt row itself is kept: it is the delivery history, holds no personal data, and the cap only
-- ever counts attempts that still name a conversation.
-- Drop-then-add, not `if not exists`: a dev database that applied an earlier draft of this file would otherwise keep
-- the NO ACTION version. The constraint is validated (not NOT VALID): every existing row has a null column, so the
-- check is free, and a constraint left NOT VALID for good would only be a loose end.
alter table inbound.message_attempt drop constraint if exists message_attempt_conversation_fk;
alter table inbound.message_attempt
  add constraint message_attempt_conversation_fk
  foreign key (tenant_id, wa_conversation_id) references inbound.whatsapp_conversation (tenant_id, id)
  on delete set null (wa_conversation_id);

-- One index serves BOTH the cap's two counts (this workflow in the last hour; every workflow in the last day) and
-- the foreign key's lookup when a conversation is deleted. It is deliberately NOT partial on `workflow_id`: the
-- foreign-key lookup has no `workflow_id` condition, so a partial index cannot serve it and every conversation
-- delete would read the tenant's whole attempt history (migration review, 2026-12-03). `workflow_id` is INCLUDEd so
-- the hourly count still reads the index alone.
drop index if exists inbound.message_attempt_automation;
create index if not exists message_attempt_conversation
  on inbound.message_attempt (tenant_id, wa_conversation_id, created_at) include (workflow_id);

-- The schema this migration leaves behind. The build's `SUPPORTED_SCHEMA` is raised to {min: 45, latest: 45}: this
-- build WRITES `workflow_id`, `wa_conversation_id` and the two conversation-flag columns, which schema 44 does not
-- have, so it cannot run against 44 (the same reason migration 000041 raised `min`, not only `latest`).
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 45';

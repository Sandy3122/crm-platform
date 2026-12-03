-- Write the migration here. Expand/contract only (PADR-025).
--
-- M6-07 loop protection (PADR-051 `05d` 106-112 as amended by `05e` §12.1 points 1 and 2; A4 points (e) and (f)).
-- Expand only: four nullable columns, one partial index, one NOT VALID foreign key. Nothing is renamed, dropped,
-- rewritten or backfilled, so an older release keeps working unchanged while this is applied.

-- 1. The circuit breaker's SOFT limit (`05e` §12.1 point 1: alert before the hard cap pauses the workflow).
--    Without a marker the soft limit would warn on every action, because the hourly count is a rolling window and
--    stays above the threshold. One timestamp per workflow makes it once an hour. `platform.workflow` already has a
--    table-level UPDATE grant for `crm_app` (000008), so no new grant is needed.
alter table platform.workflow add column if not exists soft_warned_at timestamptz;

-- 2. The per-conversation cap on workflow message actions (`05e` §12.1 point 2: at most one automated message per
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

do $message_attempt_conversation$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'message_attempt_conversation_fk'
      and conrelid = 'inbound.message_attempt'::regclass
  ) then
    alter table inbound.message_attempt
      add constraint message_attempt_conversation_fk
      foreign key (tenant_id, wa_conversation_id) references inbound.whatsapp_conversation (tenant_id, id)
      not valid;
  end if;
end
$message_attempt_conversation$;

-- The cap's two counts (this workflow in the last hour; every workflow in the last day) read exactly this index.
-- Partial: only automated sends are ever counted. No release reads this table from a deployed copy yet (nothing is
-- deployed), so a plain `create index` is safe here; once a release is live, a further index on this table needs
-- `create index concurrently` in its own `--! no-transaction` migration (the note migration 000042 left).
create index if not exists message_attempt_automation
  on inbound.message_attempt (tenant_id, wa_conversation_id, created_at)
  where workflow_id is not null;

-- 3. A conversation whose automated send was dropped by the cap is flagged for staff (`05e` §12.1 point 2:
--    "the conversation is flagged for staff"). The code is a fixed reason code, never free text, never a name.
alter table inbound.whatsapp_conversation add column if not exists automation_flagged_at timestamptz;
alter table inbound.whatsapp_conversation add column if not exists automation_flag_code text
  check (automation_flag_code is null or automation_flag_code ~ '^[a-z0-9_]{1,64}$');
grant update (automation_flagged_at, automation_flag_code) on inbound.whatsapp_conversation to crm_app;

-- The schema this migration leaves behind. The build's `SUPPORTED_SCHEMA` is raised to {min: 45, latest: 45}: this
-- build WRITES `workflow_id`, `wa_conversation_id` and the two conversation-flag columns, which schema 44 does not
-- have, so it cannot run against 44 (the same reason migration 000041 raised `min`, not only `latest`).
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 45';

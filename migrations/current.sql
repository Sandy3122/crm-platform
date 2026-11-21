-- M4-05 (PADR-014, 048, 081 item 11): the platform's WhatsApp conversation row links to its staff thread and says what
-- kind of sender it is keyed by. Expand only (PADR-025). Written to be safe to run twice (graphile-migrate re-runs
-- current.sql while it is being developed).

set local lock_timeout = '5s';

----------------------------------------------------------------------------------------------
-- 1. The link to the staff thread (conversation.conversation) and the sender kind.
--    conversation_id: set once by the inbox processor; no foreign key, because the erasure role deletes these rows
--    by number and the conversation module detaches its own threads (000026 note).
--    sender_kind: 'phone' (contact_wa_id holds the digits without "+") or 'provider_user' (a sender with no phone
--    number: contact_wa_id holds the provider's business-scoped user id exactly). Existing rows are phone senders.
----------------------------------------------------------------------------------------------
alter table inbound.whatsapp_conversation
  add column if not exists conversation_id uuid,
  add column if not exists sender_kind text not null default 'phone';

alter table inbound.whatsapp_conversation drop constraint if exists whatsapp_conversation_sender_kind_check;
alter table inbound.whatsapp_conversation add constraint whatsapp_conversation_sender_kind_check
  check (sender_kind in ('phone', 'provider_user'));

-- the processor links a row to its thread; insert is already granted on the whole table (000010)
grant update (conversation_id) on inbound.whatsapp_conversation to crm_app;

----------------------------------------------------------------------------------------------
-- 2. The inbox system check added `not valid` in 000038 (no scan under an exclusive lock then) is validated now.
--    Validating takes a SHARE UPDATE EXCLUSIVE lock only, so webhooks keep storing; validating twice is a no-op.
----------------------------------------------------------------------------------------------
alter table inbound.inbox validate constraint inbox_system_check;

create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 39';

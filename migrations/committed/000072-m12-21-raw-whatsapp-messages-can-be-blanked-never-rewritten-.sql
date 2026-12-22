--! Previous: sha1:534f15b5150a55aaad95e02b7170e2f97d5b2df6
--! Hash: sha1:125ba54f7382b697820a82867ee59e1d50994467
--! Message: M12-21 raw WhatsApp messages can be blanked, never rewritten; schema version 72

-- M12-21: raw incoming WhatsApp messages can be blanked (never rewritten). Expand/contract only (PADR-025).
--  * crm_app may update inbound.inbox.payload, and a trigger allows exactly one new value, {"erased": true}, on a
--    WhatsApp entry only. The rule of 000039 (block 13e: crm_app never rewrites a stored payload) otherwise stands: a
--    Meta lead or a website entry cannot be changed at all, and a blanked entry never gets its text back.
--  * Used by the erasure of a person and by the 30-day clearing (src/platform/inbound/raw-messages.ts, raw-purge.ts).
--    The row stays, so a repeated webhook is still recognised by (tenant_id, system, vendor_event_id).
--  * The index holds only messages whose text is still there; the 30-day clearing keeps it small. Its condition is
--    written the same way in raw-messages.ts (STILL_RAW).
set local lock_timeout = '5s';

create or replace function inbound.inbox_payload_only_erased() returns trigger
  language plpgsql set search_path = pg_catalog as $$
begin
  if old.system in ('gallabox', 'whatsapp') and new.payload = '{"erased": true}'::jsonb then
    return new;
  end if;
  raise exception 'a stored inbox payload can only be replaced by the fixed erased value' using errcode = '23514';
end
$$;

create or replace trigger inbox_payload_only_erased before update on inbound.inbox
  for each row when (old.payload is distinct from new.payload)
  execute function inbound.inbox_payload_only_erased();

grant update (payload) on inbound.inbox to crm_app;

create index if not exists inbox_raw_message on inbound.inbox (tenant_id, received_at)
  where system in ('gallabox', 'whatsapp') and payload <> '{"erased": true}'::jsonb;

-- SUPPORTED_SCHEMA {min: 72, latest: 72}: an erasure updates inbox.payload, which crm_app may not do on schema 71
-- (42501), so this build would refuse every erasure there.
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 72';

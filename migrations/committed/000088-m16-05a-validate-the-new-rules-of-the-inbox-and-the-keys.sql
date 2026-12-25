--! Previous: sha1:741689fc96684938adf7070a0acce09af16d55b8
--! Hash: sha1:f15c2336132544689ba3db6d1fcf2c3cbd2f12b6
--! Message: M16-05a validate the new rules of the inbox and the keys

-- M16-05a, third step (copy into migrations/current.sql after 000087 is committed). Expand only, re-runnable.
-- The constraints 000086 added NOT VALID on inbound.inbox and platform.webhook_key are validated now, as 000039 validated the
-- inbox system check of 000038. VALIDATE takes SHARE UPDATE EXCLUSIVE: reads and writes of the table go on while it reads the
-- old rows; a foreign key also takes ROW SHARE on inbound.lead_source. Validating a constraint that is already valid does nothing.
-- Every old row meets them: the new columns are empty on old rows and the systems and outcomes are the old ones.
set local lock_timeout = '5s';

-- 000087 must have left a valid index (a failed concurrent build leaves an invalid one that `if not exists` skips)
do $m16_05a_index$
begin
  if not exists (select 1 from pg_index x
                  where x.indexrelid = to_regclass('inbound.inbox_lead_source') and x.indisvalid) then
    raise exception 'm16-05a: inbound.inbox_lead_source is missing or invalid: run "drop index concurrently if exists '
      'inbound.inbox_lead_source" outside a transaction, then 000087 again';
  end if;
end
$m16_05a_index$;

alter table inbound.inbox validate constraint inbox_lead_source_fkey;
alter table inbound.inbox validate constraint inbox_one_owner;
alter table inbound.inbox validate constraint inbox_system_known;
alter table inbound.inbox validate constraint inbox_lead_source_owner;
alter table inbound.inbox validate constraint inbox_lead_outcome_known;
alter table inbound.inbox validate constraint inbox_lead_webhook_outcome;
alter table inbound.inbox validate constraint inbox_body_hash;
alter table platform.webhook_key validate constraint webhook_key_lead_source_fkey;
alter table platform.webhook_key validate constraint webhook_key_one_owner;
alter table platform.webhook_key validate constraint webhook_key_owned_or_ending;
alter table platform.webhook_key validate constraint webhook_key_lead_source_v1;

-- SUPPORTED_SCHEMA {min: 86, latest: 88}: nothing in the code needs 87 or 88 (only `latest` moves, as in M12-08 and M12-09).
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 88';

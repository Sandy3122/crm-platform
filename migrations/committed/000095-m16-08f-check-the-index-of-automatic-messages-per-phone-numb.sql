--! Previous: sha1:e6e2790c70dad54d5255ba78362e6f01a53210dd
--! Hash: sha1:fce999b99805d18b16cd3bd4d06c9d19d20ba285
--! Message: M16-08f check the index of automatic messages per phone number

-- M16-08f1, second step: refuse to go on without a valid index (as 000088), then the schema version. Expand only, re-runnable.
set local lock_timeout = '5s';
do $m16_08f1_index$
begin
  if not exists (select 1 from pg_index x
                  where x.indexrelid = to_regclass('inbound.message_attempt_recipient_recent') and x.indisvalid) then
    raise exception 'm16-08f1: inbound.message_attempt_recipient_recent is missing or invalid: run "drop index concurrently if exists '
      'inbound.message_attempt_recipient_recent" outside a transaction, run the SQL of 000094 by hand, then migrate again';
  end if;
end
$m16_08f1_index$;

-- SUPPORTED_SCHEMA {min: 93, latest: 95}: the code reads nothing new; the cap by number runs on 93 too (slower, without the index).
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 95';

--! Previous: sha1:21180a61640e6c07064aa4e201c0fefee70370a9
--! Hash: sha1:277a7d93c9ed30b8af583380e06f0c5a0d30d4ed
--! Message: Pre-M9 hotfix: widen sync_attention_item kind CHECK for erased_patient, schema 51

-- Write the migration here. Expand/contract only (PADR-025).

-- Pre-M9 hotfix (docs/build/TASKS-M9-HOTFIX.md): a Unite appointment with no PIN match whose phone an erasure
-- fingerprinted creates nothing and opens an `erased_patient` attention item instead (PADR-042). Expand only: the kind
-- list grows by one value, so every existing row still passes and no reader of the old list breaks. Drop-and-add keeps
-- this file safe to run again (graphile-migrate re-applies current.sql on every watch).
-- A long sync transaction holding the table must not make this wait and block every write behind it: give up instead.
set local lock_timeout = '5s';
alter table platform.sync_attention_item drop constraint if exists sync_attention_item_kind_check;
alter table platform.sync_attention_item
  add constraint sync_attention_item_kind_check
  check (kind in ('missing', 'needs_attention', 'possible_rebooking', 'unknown_status', 'bad_time', 'no_pin',
                  'erased_patient', 'reopened', 'attendance_reverted', 'operation_conflict', 'operation_unknown'));

-- The schema this migration leaves behind, the next after 000050. A worker on an older schema cannot write
-- `erased_patient` (constraint violation 23514), so the readiness check must require this version too.
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 51';

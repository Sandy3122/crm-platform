--! Previous: sha1:db79a93165abfdd4175606beb44a6f9d085003ad
--! Hash: sha1:c54979e3a5e3a2845501ae78ff8acb883c366686
--! Message: M12-10: merge target and feed id on the change feed

-- Write the migration here. Expand/contract only (PADR-025).

-- M12-10: every feed gets its own random id, made by the database. Cursors carry it, so a position given by another feed, or
-- by this one before the database was put back to an earlier point, is refused instead of silently skipping entries.
-- The default is volatile, so existing rows each get their own id; this rewrites the table, which holds one row per tenant.
set local lock_timeout = '5s';

alter table platform.feed_state add column if not exists feed_id uuid not null default gen_random_uuid();

-- M12-10: the surviving record on a merge entry of the change feed (PADR-043).
-- Expand only: a nullable column without a default (no table rewrite); older code does not name it and keeps working.
-- No foreign key: the survivor may be erased or merged itself later, and the entry must stay as it was written.
-- crm_app already holds INSERT on the whole table; it gets no UPDATE on this column (an entry is never rewritten).
-- The CHECK is validated here because change_entry is small everywhere this runs (nothing is live yet). A later CHECK on a
-- filled table must be added NOT VALID and validated in the next migration, as 000018 and 000019 did.

alter table platform.change_entry add column if not exists merged_into uuid;

do $merged_into$
begin
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'platform.change_entry'::regclass and conname = 'change_entry_merged_into_check'
  ) then
    alter table platform.change_entry add constraint change_entry_merged_into_check
      check (merged_into is null or op = 'merged');
  end if;
end
$merged_into$;

-- SUPPORTED_SCHEMA {min: 74, latest: 74}: the feed writes and reads merged_into and feed_id, which schema 73 does not have (42703).
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 74';

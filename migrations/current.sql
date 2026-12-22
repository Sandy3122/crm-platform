-- Write the migration here. Expand/contract only (PADR-025).

-- M12-10: the surviving record on a merge entry of the change feed (PADR-043).
-- Expand only: a nullable column without a default (no table rewrite); older code does not name it and keeps working.
-- No foreign key: the survivor may be erased or merged itself later, and the entry must stay as it was written.
-- crm_app already holds INSERT on the whole table; it gets no UPDATE on this column (an entry is never rewritten).
-- The CHECK is validated here because change_entry is small everywhere this runs (no live data yet).
set local lock_timeout = '5s';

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

-- SUPPORTED_SCHEMA {min: 74, latest: 74}: the feed writes and reads merged_into, which schema 73 does not have (42703).
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 74';

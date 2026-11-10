--! Previous: sha1:afa1d1753fd5129b50f80d1bff810468a47e98b8
--! Hash: sha1:10e5becaf9acf514e4f59dcadfcf817be076b2b3
--! Message: M1-17: entity_type CHECK on the change feed

-- Write the migration here. Expand/contract only (PADR-025).

-- M1-17: entity_type CHECK on the change feed, listing the entity types every M1 module actually writes through
-- recordChange. Guarded so it can run again on a database that already has it (db:watch, then db:commit).
-- NOT VALID buys nothing in one transaction (ACCESS EXCLUSIVE is held through the VALIDATE scan below); this is
-- really a plain ADD CONSTRAINT with a full scan, acceptable only because change_entry is empty or small in
-- every environment this runs in (no production traffic yet). Any later widening, once there is live data,
-- must split NOT VALID (own migration) and VALIDATE (next migration, SHARE UPDATE EXCLUSIVE) as 000018/000019 did.
set local lock_timeout = '5s';

do $change_entry$
begin
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'platform.change_entry'::regclass
       and conname = 'change_entry_entity_type_check'
       and pg_get_constraintdef(oid) like '%conversation%'
  ) then
    alter table platform.change_entry drop constraint if exists change_entry_entity_type_check;
    alter table platform.change_entry add constraint change_entry_entity_type_check
      check (entity_type in ('contact', 'consent', 'relationship', 'contact_merge', 'company', 'inquiry',
                              'referrer', 'task', 'deal', 'conversation')) not valid;
    alter table platform.change_entry validate constraint change_entry_entity_type_check;
  end if;
end
$change_entry$;

create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 28';

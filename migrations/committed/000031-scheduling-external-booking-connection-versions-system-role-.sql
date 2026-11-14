--! Previous: sha1:b2f5324701aa70b6fabcd41d6066ef02a00dba84
--! Hash: sha1:75b582dda3ec8a6af6acce8d31b10727ab3f77ef
--! Message: scheduling: external booking connection, versions, system role marker, feed types

-- Write the migration here. Expand/contract only (PADR-025).

-- M2-03: the booking system of a Location (PADR-061, 05e:172; PADR-015). Until now nothing said that a Location's
-- bookings live in an external system (Unite), so the guard in src/platform/booking/source.ts had no production input.
-- Expand only: one new table, nothing reads it yet in a running release.
--  * A row says "this Location's booking system of record is the external connection"; no row (or only disabled ones)
--    means Scheduling owns it. At most ONE active row per Location (PADR-015): a partial unique index.
--  * `provider` is a short code of the integration (the first is 'unite'); the credentials and the adapter belong to the
--    integration module, not here. No personal data.
--  * Switching a Location between systems is a planned cutover (05e:172), done by the integration setup; this table
--    only records the result. Rows are disabled, never deleted (history of which system owned a Location).
-- Guarded so it can run again (db:watch, then db:commit).
set local lock_timeout = '5s';

do $migration$
begin
  if to_regclass('platform.location_booking_connection') is not null then
    return;
  end if;

  create table platform.location_booking_connection (
    tenant_id    uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id           uuid not null default uuidv7(),
    location_id  uuid not null,
    provider     text not null check (provider ~ '^[a-z][a-z0-9_]{1,39}$'),
    state        text not null default 'active' check (state in ('active', 'disabled')),
    created_at   timestamptz not null default now(),
    primary key (tenant_id, id),
    foreign key (tenant_id, location_id) references platform.location (tenant_id, id)
  );
  create unique index location_booking_connection_one_active
    on platform.location_booking_connection (tenant_id, location_id) where state = 'active';
  call platform.protect_tenant_table('platform.location_booking_connection');
end
$migration$;

-- The change feed learns the Scheduling entity types (same pattern as 000028; the table is empty or small in every
-- environment this runs in, no production traffic yet).
do $change_entry$
begin
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'platform.change_entry'::regclass
       and conname = 'change_entry_entity_type_check'
       and pg_get_constraintdef(oid) like '%location_schedule%'
  ) then
    alter table platform.change_entry drop constraint if exists change_entry_entity_type_check;
    alter table platform.change_entry add constraint change_entry_entity_type_check
      check (entity_type in ('contact', 'consent', 'relationship', 'contact_merge', 'company', 'inquiry',
                              'referrer', 'task', 'deal', 'conversation', 'booking', 'booking_service',
                              'bookable_resource', 'resource_type', 'location_schedule')) not valid;
    alter table platform.change_entry validate constraint change_entry_entity_type_check;
  end if;
end
$change_entry$;

revoke all on platform.location_booking_connection from crm_app;
-- the integration setup creates connections and disables them (only `state` changes); no delete: the history stays
grant select, insert on platform.location_booking_connection to crm_app;
grant update (state) on platform.location_booking_connection to crm_app;


-- Versions for ETags and the change feed (PADR-013: every resource carries a version). A resource's or service's
-- version also moves when its schedule or eligibility rows change; a Location's schedule_version moves when its opening
-- hours, closures or booking rules change. Constant defaults: a metadata-only change, no table rewrite.
alter table platform.booking_service add column if not exists version integer not null default 1;
alter table platform.booking_service add column if not exists updated_at timestamptz not null default now();
alter table platform.bookable_resource add column if not exists version integer not null default 1;
alter table platform.bookable_resource add column if not exists updated_at timestamptz not null default now();
-- The one system role of a tenant, "Tenant admin" (M2-03a), is marked so the bootstrap never trusts a role merely
-- because of its name (a role made by a person with the same name is refused, never topped up).
alter table iam.role add column if not exists is_system boolean not null default false;

-- last: the hot Location table is locked for the shortest time
alter table platform.location add column if not exists schedule_version integer not null default 1;

create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 31';

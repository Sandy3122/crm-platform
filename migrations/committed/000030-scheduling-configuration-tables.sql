--! Previous: sha1:d607b227b9b263aaf98ed57fcf5442a5fab7ef6c
--! Hash: sha1:b2f5324701aa70b6fabcd41d6066ef02a00dba84
--! Message: scheduling configuration tables

-- Write the migration here. Expand/contract only (PADR-025).

-- M2-02: Scheduling configuration (PADR-061, 05e:173-177). Expand only: eight new tables and one nullable column on
-- platform.bookable_resource. Nothing is read or written by a running release yet.
--  * Recurring hours are LOCAL wall-clock rules: a weekday (ISO 1 Monday to 7 Sunday, as src/platform/locale/hours.ts)
--    and times to the minute, with no offset. The zone is the Location's (platform.location.time_zone); bookings stay
--    UTC instants (05e:178). No table here stores a zone or an instant.
--  * Ranges that must not overlap are guarded by exclusion constraints (btree_gist is already used by 000007), so two
--    writers cannot create contradictory hours.
--  * Closures and time off are inclusive dates. The locale pack's holidays stay in code: only the tenant's own
--    additions are stored. Both carry a fixed category, never free text, and no health value: time off is a named
--    person's schedule, and "sick" would record an employee's health (isolation-auditor and migration-reviewer, M2-02).
--  * A range cannot cross midnight (opens before closes): a night shift is two rows on two weekdays; 24:00 ends a day.
--  * Booking rules are one row per Location; no row means the platform defaults (in code). The cancellation window is
--    not here: PADR-061 does not list it, so it comes with the task that enforces it (M2-06).
--  * A resource fixed to one Location (bookable_resource.location_id set) must only have working hours at that
--    Location: the write command checks it (M2-03); the database cannot say it with a nullable column.
-- Guarded so it can run again (db:watch, then db:commit).
set local lock_timeout = '5s';

do $migration$
begin
  if to_regclass('platform.location_opening_hours') is not null then
    return;
  end if;

  -- Location opening hours: several ranges a day are allowed (a lunch break splits the day); they may not overlap.
  create table platform.location_opening_hours (
    tenant_id    uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id           uuid not null default uuidv7(),
    location_id  uuid not null,
    weekday      smallint not null check (weekday between 1 and 7),
    opens_at     time not null check (extract(second from opens_at) = 0),
    closes_at    time not null check (extract(second from closes_at) = 0),
    primary key (tenant_id, id),
    check (opens_at < closes_at),
    foreign key (tenant_id, location_id) references platform.location (tenant_id, id),
    constraint location_opening_hours_no_overlap
      exclude using gist (
        tenant_id with =, location_id with =, weekday with =,
        tsrange(date '2000-01-01' + opens_at, date '2000-01-01' + closes_at) with &&
      )
  );
  call platform.protect_tenant_table('platform.location_opening_hours');

  -- Dated closures of a Location (the tenant's own additions to the pack's holidays), first and last day included;
  -- they may not overlap.
  create table platform.location_closure (
    tenant_id    uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id           uuid not null default uuidv7(),
    location_id  uuid not null,
    first_day    date not null,
    last_day     date not null,
    category     text not null check (category in ('holiday', 'maintenance', 'training', 'other')),
    primary key (tenant_id, id),
    check (first_day <= last_day),
    foreign key (tenant_id, location_id) references platform.location (tenant_id, id),
    constraint location_closure_no_overlap
      exclude using gist (
        tenant_id with =, location_id with =, daterange(first_day, last_day, '[]') with &&
      )
  );
  call platform.protect_tenant_table('platform.location_closure');

  -- Kinds of resource ("dentist", "chair"): a service can name a kind instead of one named resource.
  create table platform.resource_type (
    tenant_id  uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id         uuid not null default uuidv7(),
    name       text not null check (length(name) between 1 and 100),
    primary key (tenant_id, id),
    unique (tenant_id, name)
  );
  call platform.protect_tenant_table('platform.resource_type');

  -- Working hours of a resource, with the Location of that working day (a person can work at two Locations on
  -- different days, 05e:175). One person cannot work two overlapping ranges, even at two Locations.
  create table platform.resource_working_hours (
    tenant_id    uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id           uuid not null default uuidv7(),
    resource_id  uuid not null,
    location_id  uuid not null,
    weekday      smallint not null check (weekday between 1 and 7),
    starts_at    time not null check (extract(second from starts_at) = 0),
    ends_at      time not null check (extract(second from ends_at) = 0),
    primary key (tenant_id, id),
    check (starts_at < ends_at),
    foreign key (tenant_id, resource_id) references platform.bookable_resource (tenant_id, id),
    foreign key (tenant_id, location_id) references platform.location (tenant_id, id),
    constraint resource_working_hours_no_overlap
      exclude using gist (
        tenant_id with =, resource_id with =, weekday with =,
        tsrange(date '2000-01-01' + starts_at, date '2000-01-01' + ends_at) with &&
      )
  );
  create index resource_working_hours_location_idx
    on platform.resource_working_hours (tenant_id, location_id, weekday);
  call platform.protect_tenant_table('platform.resource_working_hours');

  -- Recurring breaks of a resource (every week on that weekday, whatever the Location).
  create table platform.resource_break (
    tenant_id    uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id           uuid not null default uuidv7(),
    resource_id  uuid not null,
    weekday      smallint not null check (weekday between 1 and 7),
    starts_at    time not null check (extract(second from starts_at) = 0),
    ends_at      time not null check (extract(second from ends_at) = 0),
    primary key (tenant_id, id),
    check (starts_at < ends_at),
    foreign key (tenant_id, resource_id) references platform.bookable_resource (tenant_id, id),
    constraint resource_break_no_overlap
      exclude using gist (
        tenant_id with =, resource_id with =, weekday with =,
        tsrange(date '2000-01-01' + starts_at, date '2000-01-01' + ends_at) with &&
      )
  );
  call platform.protect_tenant_table('platform.resource_break');

  -- Dated time off of a resource, whole days, first and last day included. A fixed category: no free text, no health value.
  create table platform.resource_time_off (
    tenant_id    uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id           uuid not null default uuidv7(),
    resource_id  uuid not null,
    first_day    date not null,
    last_day     date not null,
    category     text not null check (category in ('leave', 'training', 'unavailable', 'other')),
    primary key (tenant_id, id),
    check (first_day <= last_day),
    foreign key (tenant_id, resource_id) references platform.bookable_resource (tenant_id, id),
    constraint resource_time_off_no_overlap
      exclude using gist (
        tenant_id with =, resource_id with =, daterange(first_day, last_day, '[]') with &&
      )
  );
  call platform.protect_tenant_table('platform.resource_time_off');

  -- Who can deliver a service (05e:176): one resource type, or one named resource, per row.
  create table platform.booking_service_eligibility (
    tenant_id         uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id                uuid not null default uuidv7(),
    service_id        uuid not null,
    resource_type_id  uuid,
    resource_id       uuid,
    primary key (tenant_id, id),
    check (num_nonnulls(resource_type_id, resource_id) = 1),
    foreign key (tenant_id, service_id) references platform.booking_service (tenant_id, id),
    foreign key (tenant_id, resource_type_id) references platform.resource_type (tenant_id, id),
    foreign key (tenant_id, resource_id) references platform.bookable_resource (tenant_id, id)
  );
  create unique index booking_service_eligibility_type_key
    on platform.booking_service_eligibility (tenant_id, service_id, resource_type_id)
    where resource_type_id is not null;
  create unique index booking_service_eligibility_resource_key
    on platform.booking_service_eligibility (tenant_id, service_id, resource_id)
    where resource_id is not null;
  call platform.protect_tenant_table('platform.booking_service_eligibility');

  -- Booking rules of a Location (05e:177), within platform bounds: slot granularity, minimum notice, how far ahead.
  create table platform.location_booking_rule (
    tenant_id            uuid not null default platform.current_tenant_id() references platform.tenant (id),
    location_id          uuid not null,
    slot_granularity_min integer not null check (slot_granularity_min between 5 and 120),
    min_notice_min       integer not null check (min_notice_min between 0 and 43200),
    max_days_ahead       integer not null check (max_days_ahead between 1 and 730),
    -- from the platform clock (no default)
    updated_at           timestamptz not null,
    primary key (tenant_id, location_id),
    foreign key (tenant_id, location_id) references platform.location (tenant_id, id)
  );
  call platform.protect_tenant_table('platform.location_booking_rule');

  -- last, so the exclusive lock on bookable_resource is held for the shortest time (the new column is all null)
  alter table platform.bookable_resource add column resource_type_id uuid;
  alter table platform.bookable_resource
    add constraint bookable_resource_type_fk
    foreign key (tenant_id, resource_type_id) references platform.resource_type (tenant_id, id);
  -- deleting a resource type looks for rows that use it
  create index bookable_resource_type_idx on platform.bookable_resource (tenant_id, resource_type_id)
    where resource_type_id is not null;
  create index booking_service_eligibility_type_idx
    on platform.booking_service_eligibility (tenant_id, resource_type_id) where resource_type_id is not null;
  create index booking_service_eligibility_resource_idx
    on platform.booking_service_eligibility (tenant_id, resource_id) where resource_id is not null;
end
$migration$;

revoke all on platform.location_opening_hours, platform.location_closure, platform.resource_type,
  platform.resource_working_hours, platform.resource_break, platform.resource_time_off,
  platform.booking_service_eligibility, platform.location_booking_rule from crm_app;
-- configuration is edited by replacing rows, so these tables may be deleted from
grant select, insert, update, delete on platform.location_opening_hours, platform.location_closure,
  platform.resource_type, platform.resource_working_hours, platform.resource_break, platform.resource_time_off,
  platform.booking_service_eligibility to crm_app;
-- a Location's rules are one row that is replaced; removing it means "use the defaults"
grant select, insert, update, delete on platform.location_booking_rule to crm_app;

create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 30';

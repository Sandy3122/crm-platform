--! Previous: sha1:7218ac33c3c301964c1ff70454b73ba2565f69e0
--! Hash: sha1:f6a811fdc974dc24274bad4964b8118fb7a125fc
--! Message: bookings, resource occupancy exclusion constraint, reservations, schema version 7

-- Write the migration here. Expand/contract only (PADR-025).

-- S17-12 (PADR-061, 05e §11.1 item 2, PADR-027): Scheduling's bookings. Additive only; nothing existing changes.
-- Booked times are UTC instants. The no-double-booking rule is ONE exclusion constraint on ONE table,
-- platform.resource_occupancy: every Booking Resource link and every slot reservation writes a row there, so
-- bookings and reservations collide in the same constraint. The Booking Resource link stays the domain record.
-- Overbooking is an explicit, permissioned action that carries a reason and sets `overbooked`, which takes the
-- row out of the constraint. No personal data in these tables: attendees point at a contact by id only.
do $migration$
begin
  if to_regclass('platform.booking') is not null then
    return;
  end if;

  set local lock_timeout = '5s';

  create table platform.bookable_resource (
    tenant_id    uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id           uuid not null default uuidv7(),
    -- null = a person who can work at several Locations (the Location link is then per working day, a later
    -- table); set = a thing fixed to one Location (a chair). Booking checks the match when it is set.
    location_id  uuid,
    name         text not null check (length(name) between 1 and 200),
    created_at   timestamptz not null default now(),
    primary key (tenant_id, id),
    unique nulls not distinct (tenant_id, location_id, name),
    foreign key (tenant_id, location_id) references platform.location (tenant_id, id)
  );
  call platform.protect_tenant_table('platform.bookable_resource');
  grant select, insert, update on platform.bookable_resource to crm_app;

  create table platform.booking_service (
    tenant_id         uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id                uuid not null default uuidv7(),
    name              text not null check (length(name) between 1 and 200),
    duration_minutes  integer not null check (duration_minutes between 1 and 1440),
    buffer_before_min integer not null default 0 check (buffer_before_min between 0 and 240),
    buffer_after_min  integer not null default 0 check (buffer_after_min between 0 and 240),
    group_capacity    integer not null default 1 check (group_capacity between 1 and 500),
    created_at        timestamptz not null default now(),
    primary key (tenant_id, id),
    unique (tenant_id, name)
  );
  call platform.protect_tenant_table('platform.booking_service');
  grant select, insert, update on platform.booking_service to crm_app;

  create table platform.booking (
    tenant_id     uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id            uuid not null default uuidv7(),
    location_id   uuid not null,
    service_id    uuid not null,
    starts_at     timestamptz not null,
    ends_at       timestamptz not null,
    capacity      integer not null check (capacity between 1 and 500),
    status        text not null default 'booked' check (status in ('booked', 'cancelled')),
    cancel_reason text check (length(cancel_reason) between 1 and 500),
    version       integer not null default 1,
    created_at    timestamptz not null default now(),
    updated_at    timestamptz not null default now(),
    primary key (tenant_id, id),
    check (ends_at > starts_at),
    check ((status = 'cancelled') = (cancel_reason is not null)),
    foreign key (tenant_id, location_id) references platform.location (tenant_id, id),
    foreign key (tenant_id, service_id) references platform.booking_service (tenant_id, id)
  );
  create index booking_location_time_idx on platform.booking (tenant_id, location_id, starts_at);
  create index booking_service_idx on platform.booking (tenant_id, service_id);
  call platform.protect_tenant_table('platform.booking');
  grant select, insert, update on platform.booking to crm_app;

  create table platform.booking_resource (
    tenant_id     uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id            uuid not null default uuidv7(),
    booking_id    uuid not null,
    resource_id   uuid not null,
    created_at    timestamptz not null default now(),
    primary key (tenant_id, id),
    unique (tenant_id, id, resource_id),
    unique (tenant_id, booking_id, resource_id),
    foreign key (tenant_id, booking_id) references platform.booking (tenant_id, id),
    foreign key (tenant_id, resource_id) references platform.bookable_resource (tenant_id, id)
  );
  call platform.protect_tenant_table('platform.booking_resource');
  grant select, insert on platform.booking_resource to crm_app;

  -- Attendance: booked -> confirmed -> attended | no_show (or cancelled with the booking). A contact is
  -- referenced by id only (the contact module arrives later, so there is no foreign key yet).
  create table platform.booking_attendee (
    tenant_id       uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id              uuid not null default uuidv7(),
    booking_id      uuid not null,
    contact_id      uuid not null,
    status          text not null default 'booked'
                    check (status in ('booked', 'confirmed', 'attended', 'no_show', 'cancelled')),
    overbooked      boolean not null default false,
    overbook_reason text check (length(overbook_reason) between 1 and 500),
    attended_at     timestamptz,
    created_at      timestamptz not null default now(),
    updated_at      timestamptz not null default now(),
    primary key (tenant_id, id),
    unique (tenant_id, booking_id, contact_id),
    check (overbooked = (overbook_reason is not null)),
    check ((status = 'attended') = (attended_at is not null)),
    foreign key (tenant_id, booking_id) references platform.booking (tenant_id, id)
  );
  create index booking_attendee_contact_idx on platform.booking_attendee (tenant_id, contact_id);
  call platform.protect_tenant_table('platform.booking_attendee');
  grant select, insert, update on platform.booking_attendee to crm_app;

  -- A short hold on a resource. Not a Booking and has no booking status. "expired" and "released" free the slot.
  create table platform.slot_reservation (
    tenant_id    uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id           uuid not null default uuidv7(),
    resource_id  uuid not null,
    starts_at    timestamptz not null,
    ends_at      timestamptz not null,
    expires_at   timestamptz not null,
    state        text not null default 'active' check (state in ('active', 'expired', 'released')),
    created_at   timestamptz not null default now(),
    primary key (tenant_id, id),
    check (ends_at > starts_at),
    unique (tenant_id, id, resource_id),
    foreign key (tenant_id, resource_id) references platform.bookable_resource (tenant_id, id)
  );
  create index slot_reservation_due_idx on platform.slot_reservation (tenant_id, expires_at) where state = 'active';
  create index slot_reservation_resource_idx on platform.slot_reservation (tenant_id, resource_id);
  call platform.protect_tenant_table('platform.slot_reservation');
  grant select, insert, update on platform.slot_reservation to crm_app;

  create table platform.resource_occupancy (
    tenant_id            uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id                   uuid not null default uuidv7(),
    resource_id          uuid not null,
    kind                 text not null check (kind in ('booking', 'reservation')),
    booking_resource_id  uuid,
    reservation_id       uuid,
    occupied             tstzrange not null check (not isempty(occupied) and not lower_inf(occupied) and not upper_inf(occupied)),
    active               boolean not null default true,
    overbooked           boolean not null default false,
    overbook_reason      text check (length(overbook_reason) between 1 and 500),
    created_at           timestamptz not null default now(),
    primary key (tenant_id, id),
    check (overbooked = (overbook_reason is not null)),
    check ((kind = 'booking') = (booking_resource_id is not null)),
    check ((kind = 'reservation') = (reservation_id is not null)),
    check (not (overbooked and kind = 'reservation')),
    foreign key (tenant_id, resource_id) references platform.bookable_resource (tenant_id, id),
    -- the occupancy row must name the same resource as the link or the hold it belongs to
    foreign key (tenant_id, booking_resource_id, resource_id)
      references platform.booking_resource (tenant_id, id, resource_id),
    foreign key (tenant_id, reservation_id, resource_id)
      references platform.slot_reservation (tenant_id, id, resource_id),
    constraint resource_occupancy_no_overlap
      exclude using gist (tenant_id with =, resource_id with =, occupied with &&)
      where (active and not overbooked)
  );
  create index resource_occupancy_resource_idx on platform.resource_occupancy (tenant_id, resource_id);
  create unique index resource_occupancy_link_key on platform.resource_occupancy (tenant_id, booking_resource_id)
    where booking_resource_id is not null;
  create unique index resource_occupancy_reservation_key on platform.resource_occupancy (tenant_id, reservation_id)
    where reservation_id is not null;
  call platform.protect_tenant_table('platform.resource_occupancy');
  -- only these two columns ever change after insert: a bug elsewhere cannot move a row to another resource or
  -- flip the overbooked flag (overbooking is decided at insert, with the permission check in front of it)
  grant select, insert on platform.resource_occupancy to crm_app;
  grant update (occupied, active) on platform.resource_occupancy to crm_app;
end
$migration$;

-- Every migration replaces this function with its own number (a test keeps it equal to the latest file).
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 7';

--! Previous: sha1:37828efae85db7a6cfe488f00888451933b1aece
--! Hash: sha1:31f0599806294cbf06f4d960551b25a7d5fb5313
--! Message: unite adapter tables: connection, doctor and visit type maps, contact external ref, booking link, window state

-- M3-03: the Unite adapter's tables (PADR-015, 037, 046, 047, 079). Expand only: new tables, new nullable columns,
-- a wider change-feed check. No release reads them yet. Guarded so it can run again (db:watch, then db:commit).
--  * unite_connection: a TENANT-level connection (credentials by reference, health, pacer). The credential itself is
--    in the secret store (PADR-079 decision 10); only an opaque reference is stored here.
--  * location_booking_connection gains the link to a connection and the Unite clinic ids (nullable: the rule that a
--    'unite' row must carry them is enforced by the connection service and tightens in a later contract step).
--  * unite_doctor_map / unite_visit_type_map: a doctor becomes a bookable resource; a VisitType value maps to a service.
--  * contact.external_ref: the Unite PIN (kind 'unite_pin', scoped by clinic) belongs to the Contact, so erasure clears it.
--  * booking_external_link: one booking = one Unite appointment (fingerprint, raw strings, sync state).
--  * unite_window_state: when each polling window is next due and whether its first load is done.
set local lock_timeout = '5s';

do $migration$
begin
  if to_regclass('platform.unite_connection') is not null then
    return;
  end if;

  create table platform.unite_connection (
    tenant_id             uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id                    uuid not null default uuidv7(),
    name                  text not null check (length(name) between 1 and 200),
    environment           text not null default 'production' check (environment in ('sandbox', 'production')),
    -- opaque reference into the secret store; never the credential, never logged
    credential_ref        text not null check (length(credential_ref) between 1 and 300),
    state                 text not null default 'active' check (state in ('active', 'disabled')),
    health                text not null default 'healthy' check (health in ('healthy', 'unhealthy', 'paused')),
    consecutive_failures  integer not null default 0 check (consecutive_failures >= 0),
    last_success_at       timestamptz,
    last_failure_at       timestamptz,
    last_contract_check_at timestamptz,
    last_contract_check_ok boolean,
    -- the one "Unmapped visit type" service of this connection (PADR-037: an unmapped value never blocks a booking)
    fallback_service_id   uuid,
    -- the per-connection pacer (PADR-022): the next call is not before pacer_next_call_at; one call at a time
    pacer_next_call_at    timestamptz,
    pacer_lease_until     timestamptz,
    version               integer not null default 1,
    created_at            timestamptz not null default now(),
    updated_at            timestamptz not null default now(),
    primary key (tenant_id, id),
    unique (tenant_id, name),
    foreign key (tenant_id, fallback_service_id) references platform.booking_service (tenant_id, id)
  );
  call platform.protect_tenant_table('platform.unite_connection');

  create table platform.unite_doctor_map (
    tenant_id             uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id                    uuid not null default uuidv7(),
    unite_connection_id   uuid not null,
    doctor_id             text not null check (length(doctor_id) between 1 and 100),
    external_name         text not null check (length(external_name) between 1 and 200),
    resource_id           uuid not null,
    created_at            timestamptz not null default now(),
    primary key (tenant_id, id),
    unique (tenant_id, unite_connection_id, doctor_id),
    unique (tenant_id, resource_id),
    foreign key (tenant_id, unite_connection_id) references platform.unite_connection (tenant_id, id),
    foreign key (tenant_id, resource_id) references platform.bookable_resource (tenant_id, id)
  );
  call platform.protect_tenant_table('platform.unite_doctor_map');

  create table platform.unite_visit_type_map (
    tenant_id             uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id                    uuid not null default uuidv7(),
    unite_connection_id   uuid not null,
    -- the vendor's raw value is the key until stable ids are known (PADR-037)
    raw_value             text not null check (length(raw_value) between 1 and 200),
    -- null = not mapped yet: bookings use the connection's fallback service and the raw value stays on the link
    service_id            uuid,
    first_seen_at         timestamptz not null default now(),
    updated_at            timestamptz not null default now(),
    primary key (tenant_id, id),
    unique (tenant_id, unite_connection_id, raw_value),
    foreign key (tenant_id, unite_connection_id) references platform.unite_connection (tenant_id, id),
    foreign key (tenant_id, service_id) references platform.booking_service (tenant_id, id)
  );
  call platform.protect_tenant_table('platform.unite_visit_type_map');

  create table contact.external_ref (
    tenant_id             uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id                    uuid not null default uuidv7(),
    contact_id            uuid not null,
    connection_id         uuid not null,
    kind                  text not null check (kind ~ '^[a-z][a-z0-9_]{1,39}$'),
    -- the vendor clinic: a PIN is unique within its clinic only, the same PIN at another clinic is another person
    scope                 text not null default '' check (length(scope) <= 100),
    value                 text not null check (length(value) between 1 and 200),
    created_at            timestamptz not null default now(),
    primary key (tenant_id, id),
    -- a Unite PIN is unique within its clinic only: it is never stored without the clinic, or the same PIN at two
    -- clinics would be one patient (PADR-015, 079 decision 8)
    check (kind <> 'unite_pin' or length(scope) between 1 and 100),
    unique (tenant_id, connection_id, kind, scope, value),
    foreign key (tenant_id, contact_id) references contact.contact (tenant_id, id),
    foreign key (tenant_id, connection_id) references platform.unite_connection (tenant_id, id)
  );
  create index external_ref_contact_idx on contact.external_ref (tenant_id, contact_id);
  call platform.protect_tenant_table('contact.external_ref');

  create table platform.booking_external_link (
    tenant_id             uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id                    uuid not null default uuidv7(),
    booking_id            uuid not null,
    unite_connection_id   uuid not null,
    clinic_id             text not null check (length(clinic_id) between 1 and 100),
    appointment_id        text not null check (length(appointment_id) between 1 and 100),
    doctor_id             text,
    visit_type_raw        text check (length(visit_type_raw) <= 200),
    -- the vendor's strings are kept as received beside what the platform made of them (PADR-046, 027)
    raw_start             text not null,
    raw_end               text not null,
    raw_status            text not null,
    fingerprint           text not null,
    sync_state            text not null default 'in_sync'
                          check (sync_state in ('in_sync', 'missing_in_external', 'needs_attention')),
    first_seen_at         timestamptz not null default now(),
    last_seen_at          timestamptz not null default now(),
    version               integer not null default 1,
    updated_at            timestamptz not null default now(),
    primary key (tenant_id, id),
    unique (tenant_id, unite_connection_id, appointment_id),
    unique (tenant_id, booking_id),
    foreign key (tenant_id, booking_id) references platform.booking (tenant_id, id),
    foreign key (tenant_id, unite_connection_id) references platform.unite_connection (tenant_id, id)
  );
  create index booking_external_link_sweep_idx
    on platform.booking_external_link (tenant_id, unite_connection_id, clinic_id, last_seen_at);
  call platform.protect_tenant_table('platform.booking_external_link');

  create table platform.unite_window_state (
    tenant_id             uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id                    uuid not null default uuidv7(),
    unite_connection_id   uuid not null,
    location_id           uuid not null,
    window_kind           text not null check (window_kind in ('near', 'recent', 'far', 'nightly', 'sweep')),
    next_due_at           timestamptz not null,
    last_attempt_at       timestamptz,
    last_complete_at      timestamptz,
    -- set when this window's first complete snapshot has been applied (PADR-079: first load, origin import, no events)
    first_load_completed_at timestamptz,
    last_row_count        integer check (last_row_count >= 0),
    consecutive_failures  integer not null default 0 check (consecutive_failures >= 0),
    primary key (tenant_id, id),
    unique (tenant_id, unite_connection_id, location_id, window_kind),
    foreign key (tenant_id, unite_connection_id) references platform.unite_connection (tenant_id, id),
    foreign key (tenant_id, location_id) references platform.location (tenant_id, id)
  );
  create index unite_window_state_due_idx on platform.unite_window_state (tenant_id, next_due_at);
  call platform.protect_tenant_table('platform.unite_window_state');
end
$migration$;

-- a Location's booking connection says which Unite connection and clinic it is bound to (nullable: expand only)
alter table platform.location_booking_connection add column if not exists unite_connection_id uuid;
alter table platform.location_booking_connection add column if not exists external_clinic_id text
  check (external_clinic_id is null or length(external_clinic_id) between 1 and 100);
alter table platform.location_booking_connection add column if not exists finance_clinic_id text
  check (finance_clinic_id is null or length(finance_clinic_id) between 1 and 100);
do $fk$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'location_booking_connection_unite_fk'
       and conrelid = 'platform.location_booking_connection'::regclass
  ) then
    alter table platform.location_booking_connection
      add constraint location_booking_connection_unite_fk
      foreign key (tenant_id, unite_connection_id) references platform.unite_connection (tenant_id, id);
  end if;
end
$fk$;
-- one Location per clinic of a connection while active
create unique index if not exists location_booking_connection_one_clinic
  on platform.location_booking_connection (tenant_id, unite_connection_id, external_clinic_id)
  where state = 'active' and unite_connection_id is not null;

-- The change feed learns the new entity types (same pattern as 000028 and 000031). NOT VALID then VALIDATE in one
-- transaction holds the table lock through the scan: acceptable only because no environment holds live data yet
-- (`prod` does not exist). Once live data exists, split this into two migrations.
do $change_entry$
begin
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'platform.change_entry'::regclass
       and conname = 'change_entry_entity_type_check'
       and pg_get_constraintdef(oid) like '%unite_connection%'
  ) then
    alter table platform.change_entry drop constraint if exists change_entry_entity_type_check;
    alter table platform.change_entry add constraint change_entry_entity_type_check
      check (entity_type in ('contact', 'consent', 'relationship', 'contact_merge', 'company', 'inquiry',
                              'referrer', 'task', 'deal', 'conversation', 'booking', 'booking_service',
                              'bookable_resource', 'resource_type', 'location_schedule',
                              'unite_connection', 'sync_attention_item', 'external_operation')) not valid;
    alter table platform.change_entry validate constraint change_entry_entity_type_check;
  end if;
end
$change_entry$;

revoke all on platform.unite_connection, platform.unite_doctor_map, platform.unite_visit_type_map,
              contact.external_ref, platform.booking_external_link, platform.unite_window_state from crm_app;
grant select, insert on platform.unite_connection, platform.unite_doctor_map, platform.unite_visit_type_map,
  platform.booking_external_link, platform.unite_window_state to crm_app;
-- column-level updates (least privilege, as 000031): identity and link columns never change after insert
grant update (name, environment, credential_ref, state, health, consecutive_failures, last_success_at, last_failure_at,
              last_contract_check_at, last_contract_check_ok, fallback_service_id, pacer_next_call_at,
              pacer_lease_until, version, updated_at) on platform.unite_connection to crm_app;
grant update (external_name, resource_id) on platform.unite_doctor_map to crm_app;
grant update (service_id, updated_at) on platform.unite_visit_type_map to crm_app;
-- a reference is added, moved to the survivor on a merge, and deleted by the erasure
grant select, insert, delete on contact.external_ref to crm_app;
grant update (contact_id) on contact.external_ref to crm_app;
grant update (doctor_id, visit_type_raw, raw_start, raw_end, raw_status, fingerprint, sync_state, last_seen_at,
              version, updated_at) on platform.booking_external_link to crm_app;
grant update (next_due_at, last_attempt_at, last_complete_at, first_load_completed_at, last_row_count,
              consecutive_failures) on platform.unite_window_state to crm_app;

create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 34';

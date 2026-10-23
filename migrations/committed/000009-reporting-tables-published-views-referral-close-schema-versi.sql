--! Previous: sha1:1717f0cc9bd9cbdbfec8d10e48ab63c6dbbda3fe
--! Hash: sha1:1778658b15639b7bd1d86639c9412e5e50142fbc
--! Message: reporting tables, published views, referral close, schema version 9

-- Write the migration here. Expand/contract only (PADR-025).

-- S17-14 (PADR-052 amended by 05e §7, PADR-034, 018, 038): reporting in primary-read mode. Additive only.
-- - Reporting-owned: platform.rollup (the numbers), platform.rollup_dirty (what needs recomputing),
--   platform.referral_close and platform.referral_adjustment (a closed month never changes; late changes become
--   adjustment lines in the next open month).
-- - Proof stubs for sources that have no module yet (Inquiry, Referrer, Invoice): minimal tables so the published read
--   views have something real to compile against. The modules that own these tables later replace the stubs; the
--   views are the contract and keep their column list. No personal data: inquiries point at nothing about a person.
-- - Published read views (PADR-034): reporting reads these and nothing else. security_invoker keeps row level
--   security of the caller on every view. Months are taken in the Location's own time zone.
-- Times come from the platform clock: no database defaults. The block makes the file safe to run again.
do $migration$
begin
  if to_regclass('platform.rollup') is not null then
    return;
  end if;

  set local lock_timeout = '5s';

  create table platform.referrer (
    tenant_id   uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id          uuid not null default uuidv7(),
    name        text not null check (length(name) between 1 and 200),
    created_at  timestamptz not null,
    primary key (tenant_id, id),
    unique (tenant_id, name)
  );
  call platform.protect_tenant_table('platform.referrer');
  grant select, insert, update on platform.referrer to crm_app;

  create table platform.inquiry (
    tenant_id     uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id            uuid not null default uuidv7(),
    location_id   uuid not null,
    referrer_id   uuid,
    patient_kind  text not null check (patient_kind in ('new', 'existing')),
    created_at    timestamptz not null,
    version       integer not null default 1,
    primary key (tenant_id, id),
    foreign key (tenant_id, location_id) references platform.location (tenant_id, id),
    foreign key (tenant_id, referrer_id) references platform.referrer (tenant_id, id)
  );
  call platform.protect_tenant_table('platform.inquiry');
  grant select, insert, update on platform.inquiry to crm_app;

  -- PADR-018: the link from an Inquiry to a Booking Attendee records how it was made
  create table platform.inquiry_link (
    tenant_id           uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id                  uuid not null default uuidv7(),
    inquiry_id          uuid not null,
    booking_attendee_id uuid not null,
    method              text not null check (method in ('exact', 'auto_matched', 'staff_confirmed')),
    linked_at           timestamptz not null,
    primary key (tenant_id, id),
    unique (tenant_id, booking_attendee_id),
    foreign key (tenant_id, inquiry_id) references platform.inquiry (tenant_id, id),
    foreign key (tenant_id, booking_attendee_id) references platform.booking_attendee (tenant_id, id)
  );
  create index inquiry_link_inquiry_idx on platform.inquiry_link (tenant_id, inquiry_id);
  call platform.protect_tenant_table('platform.inquiry_link');
  grant select, insert on platform.inquiry_link to crm_app;

  -- an Invoice points at the Booking it was issued for; no booking = unattributed, never guessed (PADR-018)
  create table platform.invoice (
    tenant_id     uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id            uuid not null default uuidv7(),
    external_ref  text not null check (length(external_ref) between 1 and 100),
    amount_minor  bigint not null check (amount_minor >= 0),
    currency      text not null check (currency ~ '^[A-Z]{3}$'),
    issued_at     timestamptz not null,
    booking_id    uuid,
    version       integer not null default 1,
    primary key (tenant_id, id),
    unique (tenant_id, external_ref),
    foreign key (tenant_id, booking_id) references platform.booking (tenant_id, id)
  );
  create index invoice_booking_idx on platform.invoice (tenant_id, booking_id);
  call platform.protect_tenant_table('platform.invoice');
  grant select, insert, update on platform.invoice to crm_app;

  -- ---------------------------------------------------------------------------------------------------------------
  -- Published read views (PADR-034). One row per Inquiry; one row per attributed Invoice.
  -- ---------------------------------------------------------------------------------------------------------------
  create view platform.rv_funnel_inquiry with (security_invoker = true) as
  select i.tenant_id,
         i.id as inquiry_id,
         i.referrer_id,
         i.patient_kind,
         coalesce(fb.location_id, i.location_id) as location_id,
         date_trunc('month', i.created_at at time zone loc.time_zone)::date as created_month,
         fb.first_booked_at,
         date_trunc('month', fb.first_booked_at at time zone loc.time_zone)::date as booked_month,
         fa.first_attended_at,
         date_trunc('month', fa.first_attended_at at time zone loc.time_zone)::date as attended_month
  from platform.inquiry i
  left join lateral (
    select b.location_id, l.linked_at as first_booked_at
    from platform.inquiry_link l
    join platform.booking_attendee a on a.tenant_id = l.tenant_id and a.id = l.booking_attendee_id
    join platform.booking b on b.tenant_id = a.tenant_id and b.id = a.booking_id
    where l.tenant_id = i.tenant_id and l.inquiry_id = i.id
    order by l.linked_at, l.id
    limit 1) fb on true
  left join lateral (
    select min(a.attended_at) as first_attended_at
    from platform.inquiry_link l
    join platform.booking_attendee a on a.tenant_id = l.tenant_id and a.id = l.booking_attendee_id
    where l.tenant_id = i.tenant_id and l.inquiry_id = i.id and a.attended_at is not null) fa on true
  join platform.location loc on loc.tenant_id = i.tenant_id and loc.id = coalesce(fb.location_id, i.location_id);
  grant select on platform.rv_funnel_inquiry to crm_app;

  -- an Invoice counts in the month of the visit it belongs to; a cancelled Booking that was rebooked hands its
  -- invoices to the new Booking (a late rebook link therefore moves revenue between periods)
  create view platform.rv_invoice_visit with (security_invoker = true) as
  select v.tenant_id,
         v.id as invoice_id,
         v.amount_minor,
         v.currency,
         eb.id as booking_id,
         eb.location_id,
         eb.starts_at as visit_at,
         date_trunc('month', eb.starts_at at time zone loc.time_zone)::date as visit_month
  from platform.invoice v
  join platform.booking ob on ob.tenant_id = v.tenant_id and ob.id = v.booking_id
  join platform.booking eb on eb.tenant_id = ob.tenant_id and eb.id = coalesce(ob.rebooked_booking_id, ob.id)
  join platform.location loc on loc.tenant_id = eb.tenant_id and loc.id = eb.location_id;
  grant select on platform.rv_invoice_visit to crm_app;

  -- ---------------------------------------------------------------------------------------------------------------
  -- Reporting-owned tables
  -- ---------------------------------------------------------------------------------------------------------------
  create table platform.rollup (
    tenant_id           uuid not null default platform.current_tenant_id() references platform.tenant (id),
    kind                text not null check (kind ~ '^[a-z][a-z0-9_.]{0,63}$'),
    definition_version  integer not null check (definition_version >= 1),
    period              date not null check (period = date_trunc('month', period)::date),
    location_id         uuid not null,
    dimension           text not null default '',                 -- e.g. the referrer; '' when the kind has none
    values              jsonb not null check (jsonb_typeof(values) = 'object'),
    data_as_of          timestamptz not null,                     -- the transaction time of the recompute
    primary key (tenant_id, kind, definition_version, period, location_id, dimension),
    foreign key (tenant_id, location_id) references platform.location (tenant_id, id)
  );
  call platform.protect_tenant_table('platform.rollup');
  grant select, insert, update, delete on platform.rollup to crm_app;

  -- what must be recomputed; the work item for a key is deduplicated on the row's id (one pending item per key)
  create table platform.rollup_dirty (
    tenant_id           uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id                  uuid not null default uuidv7(),
    kind                text not null,
    definition_version  integer not null,
    period              date not null,
    location_id         uuid not null,
    dimension           text not null default '',
    marked_at           timestamptz not null,
    primary key (tenant_id, id),
    unique (tenant_id, kind, definition_version, period, location_id, dimension)
  );
  call platform.protect_tenant_table('platform.rollup_dirty');
  grant select, insert, update, delete on platform.rollup_dirty to crm_app;

  -- PADR-052: a closed referral month is frozen with the IDs that made it; it is never rewritten
  create table platform.referral_close (
    tenant_id   uuid not null default platform.current_tenant_id() references platform.tenant (id),
    month       date not null check (month = date_trunc('month', month)::date),
    closed_at   timestamptz not null,
    frozen      jsonb not null check (jsonb_typeof(frozen) = 'array'),
    primary key (tenant_id, month)
  );
  call platform.protect_tenant_table('platform.referral_close');
  grant select, insert on platform.referral_close to crm_app;

  -- late changes to a closed month: +1 / -1 lines that land in the next open month
  create table platform.referral_adjustment (
    tenant_id     uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id            uuid not null default uuidv7(),
    source_month  date not null,
    target_month  date not null,
    location_id   uuid not null,
    referrer_id   uuid,
    step          text not null check (step in ('enquiries', 'booked', 'attended')),
    patient_kind  text not null check (patient_kind in ('new', 'existing')),
    inquiry_id    uuid not null,
    delta         smallint not null check (delta in (-1, 1)),
    created_at    timestamptz not null,
    primary key (tenant_id, id),
    unique nulls not distinct (tenant_id, source_month, location_id, referrer_id, step, patient_kind, inquiry_id)
  );
  create index referral_adjustment_target_idx on platform.referral_adjustment (tenant_id, target_month);
  call platform.protect_tenant_table('platform.referral_adjustment');
  grant select, insert, delete on platform.referral_adjustment to crm_app;
end
$migration$;

-- Every migration replaces this function with its own number (a test keeps it equal to the latest file).
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 9';

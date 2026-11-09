--! Previous: sha1:fd9bd35cf27529ba250795c3dc1ab4bc47c696a8
--! Hash: sha1:d08ea752acdb1c5acb93036b5e7bc0043c4801c9
--! Message: inactivity rule: parameter versions, previews, changes; readers switched off the proof stub; schema version 24

-- Write the migration here. Expand/contract only (PADR-025).

-- M1-11b: the inactivity rule (PADR-052 parameter change, PADR-049 work kinds) and the reporting readers switched
-- off the proof stub (PADR-034 expand step done; the stub tables stay until a later contract release).
--  * platform.parameter_version: a tenant's versioned numeric parameters (append-only: select and insert only). Each
--    version keeps the bounds it was checked against; the database refuses a value outside them.
--  * inquiry.inactivity_preview / _item: what a new inactivity value would close now (ids only), kept 24 hours.
--  * inquiry.inactivity_change: one applied change and its progress; only the progress columns can change.
--  * inquiry.stage_change.inactivity_change_id: the change a backlog close belongs to.
--  * platform.rv_funnel_inquiry and platform.rv_inquiry_attendee read the Inquiry module only (same columns, same
--    order). Before deploying: count stub rows per tenant under withTenant (this migration cannot, FORCE RLS).
-- Times come from the platform clock (no business defaults). Guarded so it can run again (db:watch, then db:commit).
set local lock_timeout = '5s';

do $migration$
begin
  if to_regclass('inquiry.inactivity_change') is not null then
    return;
  end if;

  create table platform.parameter_version (
    tenant_id          uuid not null default platform.current_tenant_id() references platform.tenant (id),
    key                text not null check (key ~ '^[a-z][a-z0-9_.]{0,63}$'),
    version            integer not null check (version >= 1),
    value              integer not null,
    min_value          integer not null,
    max_value          integer not null,
    effective_from     timestamptz not null,
    mode               text not null check (mode in ('forward', 'backlog')),
    -- the Membership that set it; no key: history outlives a removed Membership
    set_by_membership  uuid,
    set_at             timestamptz not null,
    primary key (tenant_id, key, version),
    constraint parameter_version_bounds check (min_value <= max_value),
    constraint parameter_version_in_bounds check (value between min_value and max_value)
  );
  call platform.protect_tenant_table('platform.parameter_version');

  create table inquiry.inactivity_preview (
    tenant_id     uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id            uuid default uuidv7(),
    days          integer not null check (days >= 1),
    base_version  integer not null check (base_version >= 1),
    as_of         timestamptz not null,
    cutoff        timestamptz not null,
    count         integer not null check (count >= 0),
    created_by    uuid,
    expires_at    timestamptz not null,
    primary key (tenant_id, id)
  );
  call platform.protect_tenant_table('inquiry.inactivity_preview');
  create index inactivity_preview_expires_idx on inquiry.inactivity_preview (tenant_id, expires_at);

  create table inquiry.inactivity_preview_item (
    tenant_id   uuid not null default platform.current_tenant_id() references platform.tenant (id),
    preview_id  uuid not null,
    inquiry_id  uuid not null,
    primary key (tenant_id, preview_id, inquiry_id),
    foreign key (tenant_id, preview_id) references inquiry.inactivity_preview (tenant_id, id),
    foreign key (tenant_id, inquiry_id) references inquiry.inquiry (tenant_id, id)
  );
  call platform.protect_tenant_table('inquiry.inactivity_preview_item');
  create index inactivity_preview_item_inquiry_idx on inquiry.inactivity_preview_item (tenant_id, inquiry_id);

  create table inquiry.inactivity_change (
    tenant_id    uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id           uuid default uuidv7(),
    preview_id   uuid not null,
    version      integer not null check (version >= 1),
    mode         text not null check (mode in ('forward', 'backlog')),
    planned      integer not null check (planned >= 0),
    closed       integer not null default 0 check (closed >= 0),
    skipped      integer not null default 0 check (skipped >= 0),
    cursor       uuid,
    state        text not null check (state in ('running', 'done', 'cancelled', 'failed')),
    started_by   uuid,
    started_at   timestamptz not null,
    finished_at  timestamptz,
    primary key (tenant_id, id),
    unique (tenant_id, preview_id),
    constraint inactivity_change_counts check (closed + skipped <= planned),
    constraint inactivity_change_finished check ((state = 'running') = (finished_at is null)),
    foreign key (tenant_id, preview_id) references inquiry.inactivity_preview (tenant_id, id)
  );
  call platform.protect_tenant_table('inquiry.inactivity_change');
  -- at most one change runs per tenant (the apply route answers 409 parameter_change_in_progress first)
  create unique index inactivity_change_one_running_idx on inquiry.inactivity_change (tenant_id)
    where state = 'running';
end
$migration$;

-- Outside the guard on purpose (repeatable as written): the history column, its key and index.
alter table inquiry.stage_change add column if not exists inactivity_change_id uuid;
do $fk$
begin
  if not exists (select 1 from pg_constraint where conname = 'stage_change_inactivity_change_fk'
                  and conrelid = 'inquiry.stage_change'::regclass) then
    alter table inquiry.stage_change add constraint stage_change_inactivity_change_fk
      foreign key (tenant_id, inactivity_change_id) references inquiry.inactivity_change (tenant_id, id);
  end if;
end
$fk$;
create index if not exists stage_change_inactivity_change_idx
  on inquiry.stage_change (tenant_id, inactivity_change_id) where inactivity_change_id is not null;

revoke all on platform.parameter_version, inquiry.inactivity_preview, inquiry.inactivity_preview_item,
  inquiry.inactivity_change from crm_app;
-- a parameter version is never changed: a new value is a new version
grant select, insert on platform.parameter_version to crm_app;
-- previews are short-lived: the sweep deletes expired ones (and their items) that no change refers to
grant select, insert, delete on inquiry.inactivity_preview, inquiry.inactivity_preview_item to crm_app;
-- only the progress of a change moves
grant select, insert on inquiry.inactivity_change to crm_app;
grant update (closed, skipped, cursor, state, finished_at) on inquiry.inactivity_change to crm_app;

-- Published read view (PADR-034): the same columns, names, types and order as before; the proof stub's branch is gone.
-- Months in the Location's own time zone.
create or replace view platform.rv_funnel_inquiry with (security_invoker = true) as
select i.tenant_id,
       i.id as inquiry_id,
       i.referrer_id,
       i.patient_kind,
       coalesce(fb.location_id, i.location_id) as location_id,
       date_trunc('month', i.created_at at time zone loc.time_zone)::date as created_month,
       fb.first_booked_at,
       date_trunc('month', fb.first_booked_at at time zone loc.time_zone)::date as booked_month,
       fa.first_attended_at,
       date_trunc('month', fa.first_attended_at at time zone loc.time_zone)::date as attended_month,
       i.location_id as inquiry_location_id,
       i.contact_id,
       i.outcome,
       i.stage_id,
       i.closed_at,
       date_trunc('month', i.closed_at at time zone loc.time_zone)::date as closed_month,
       i.outcome_reason,
       i.outcome_rule_version,
       ft.source_category,
       ft.provenance as attribution_provenance
from inquiry.inquiry i
left join inquiry.first_touch ft on ft.tenant_id = i.tenant_id and ft.inquiry_id = i.id
left join lateral (
  select b.location_id, l.linked_at as first_booked_at
  from inquiry.attendee_link l
  join platform.booking_attendee a on a.tenant_id = l.tenant_id and a.id = l.booking_attendee_id
  join platform.booking b on b.tenant_id = a.tenant_id and b.id = a.booking_id
  where l.tenant_id = i.tenant_id and l.inquiry_id = i.id
  order by l.linked_at, l.id
  limit 1) fb on true
left join lateral (
  select min(a.attended_at) as first_attended_at
  from inquiry.attendee_link l
  join platform.booking_attendee a on a.tenant_id = l.tenant_id and a.id = l.booking_attendee_id
  where l.tenant_id = i.tenant_id and l.inquiry_id = i.id and a.attended_at is not null) fa on true
join platform.location loc on loc.tenant_id = i.tenant_id and loc.id = coalesce(fb.location_id, i.location_id);
grant select on platform.rv_funnel_inquiry to crm_app;

-- Which Inquiry a Booking Attendee is linked to.
create or replace view platform.rv_inquiry_attendee with (security_invoker = true) as
select tenant_id, inquiry_id, booking_attendee_id from inquiry.attendee_link;
grant select on platform.rv_inquiry_attendee to crm_app;

create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 24';

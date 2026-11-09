--! Previous: sha1:c225fba4c067b74beb4754fe1e66d258e92c3cdd
--! Hash: sha1:fd9bd35cf27529ba250795c3dc1ab4bc47c696a8
--! Message: inquiry schema: stages, Inquiry, first touch, Referrer, history; reporting views read the module; schema version 23

-- Write the migration here. Expand/contract only (PADR-025).

-- M1-11a: the Inquiry module (PADR-014, 018, 034, 052). New schema "inquiry"; the reporting stubs (platform.inquiry,
-- platform.inquiry_link, platform.referrer) stay untouched and keep working: the published read view becomes the
-- union of the stub rows and the real ones (expand step; the stub goes in a later release).
--  * inquiry.stage / lost_reason / source: the tenant's own lists (one pipeline per tenant). A stage's category
--    (open, won, lost) never changes once created (no update grant), so a past outcome never moves.
--  * inquiry.referrer: a Contact or a Company that sends patients; exactly one of the two.
--  * inquiry.inquiry: one enquiry of one Contact at one Location. The outcome is STORED (copied from the stage
--    category when the stage moves), so reports never join the stage table. patient_kind is set once.
--  * inquiry.first_touch: attribution, write-once (insert only). Codes only, never free text.
--  * inquiry.first_touch_identifier: click ids and raw source values; erasable (delete), never returned by the API.
--  * inquiry.stage_change / referrer_change / attendee_link: append-only history.
-- Times come from the platform clock (no business defaults). Guarded so it can run again (db:watch, then db:commit).
set local lock_timeout = '5s';

do $migration$
begin
  if to_regclass('inquiry.inquiry') is not null then
    return;
  end if;

  create schema if not exists inquiry;

  create table inquiry.stage (
    tenant_id             uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id                    uuid default uuidv7(),
    key                   text not null check (key ~ '^[a-z][a-z0-9_]{0,63}$'),
    label                 text not null check (char_length(label) between 1 and 100),
    category              text not null check (category in ('open', 'won', 'lost')),
    position              integer not null default 0,
    is_initial            boolean not null default false,
    is_inactivity_target  boolean not null default false,
    retired_at            timestamptz,
    version               integer not null default 1 check (version >= 1),
    created_at            timestamptz not null,
    updated_at            timestamptz not null,
    primary key (tenant_id, id),
    unique (tenant_id, key),
    constraint stage_initial_open check (not is_initial or category = 'open'),
    constraint stage_inactivity_lost check (not is_inactivity_target or category = 'lost')
  );
  call platform.protect_tenant_table('inquiry.stage');
  create unique index stage_one_initial_idx on inquiry.stage (tenant_id) where is_initial and retired_at is null;
  create unique index stage_one_inactivity_target_idx on inquiry.stage (tenant_id)
    where is_inactivity_target and retired_at is null;

  create table inquiry.lost_reason (
    tenant_id   uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id          uuid default uuidv7(),
    -- "inactivity" is the automatic close's own reason, never a staff-chosen one
    key         text not null check (key ~ '^[a-z][a-z0-9_]{0,63}$' and key <> 'inactivity'),
    label       text not null check (char_length(label) between 1 and 100),
    retired_at  timestamptz,
    version     integer not null default 1 check (version >= 1),
    created_at  timestamptz not null,
    primary key (tenant_id, id),
    unique (tenant_id, key)
  );
  call platform.protect_tenant_table('inquiry.lost_reason');

  create table inquiry.source (
    tenant_id   uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id          uuid default uuidv7(),
    key         text not null check (key ~ '^[a-z][a-z0-9_]{0,63}$'),
    label       text not null check (char_length(label) between 1 and 100),
    category    text not null check (category in ('meta_ads', 'whatsapp_ad', 'google_ads', 'website', 'referral',
                                                  'walk_in', 'phone', 'organic_social', 'other', 'unknown')),
    retired_at  timestamptz,
    version     integer not null default 1 check (version >= 1),
    created_at  timestamptz not null,
    primary key (tenant_id, id),
    unique (tenant_id, key)
  );
  call platform.protect_tenant_table('inquiry.source');

  create table inquiry.referrer (
    tenant_id   uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id          uuid default uuidv7(),
    contact_id  uuid,
    company_id  uuid,
    status      text not null default 'active' check (status in ('active', 'retired')),
    version     integer not null default 1 check (version >= 1),
    created_at  timestamptz not null,
    primary key (tenant_id, id),
    check (num_nonnulls(contact_id, company_id) = 1),
    unique (tenant_id, contact_id),
    unique (tenant_id, company_id),
    -- composite keys: a foreign key check ignores RLS, so a plain id could point into another tenant
    foreign key (tenant_id, contact_id) references contact.contact (tenant_id, id),
    foreign key (tenant_id, company_id) references company.company (tenant_id, id)
  );
  call platform.protect_tenant_table('inquiry.referrer');

  create table inquiry.inquiry (
    tenant_id                uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id                       uuid default uuidv7(),
    contact_id               uuid not null,
    location_id              uuid not null,
    stage_id                 uuid not null,
    outcome                  text not null default 'open' check (outcome in ('open', 'won', 'lost')),
    closed_at                timestamptz,
    outcome_reason           text check (outcome_reason in ('explicit', 'inactivity', 'automation')),
    lost_reason_id           uuid,
    outcome_rule_version     integer,
    outcome_rule_value       integer,
    outcome_workflow_id      uuid,
    outcome_workflow_version integer,
    assignee_membership_id   uuid,
    patient_kind             text not null check (patient_kind in ('new', 'existing')),
    referrer_id              uuid,
    last_activity_at         timestamptz not null,
    custom_values            jsonb not null default '{}'::jsonb check (jsonb_typeof(custom_values) = 'object'),
    version                  integer not null default 1 check (version >= 1),
    created_at               timestamptz not null,
    updated_at               timestamptz not null,
    primary key (tenant_id, id),
    constraint inquiry_closed_iff_not_open check ((outcome = 'open') = (closed_at is null)),
    constraint inquiry_lost_has_reason check (outcome <> 'lost' or outcome_reason is not null),
    constraint inquiry_explicit_lost_has_lost_reason
      check (outcome_reason is distinct from 'explicit' or outcome <> 'lost' or lost_reason_id is not null),
    constraint inquiry_inactivity_has_rule
      check (outcome_reason is distinct from 'inactivity'
             or (outcome_rule_version is not null and outcome_rule_value is not null)),
    foreign key (tenant_id, contact_id) references contact.contact (tenant_id, id),
    foreign key (tenant_id, location_id) references platform.location (tenant_id, id),
    foreign key (tenant_id, stage_id) references inquiry.stage (tenant_id, id),
    foreign key (tenant_id, lost_reason_id) references inquiry.lost_reason (tenant_id, id),
    foreign key (tenant_id, assignee_membership_id) references iam.membership (tenant_id, id),
    foreign key (tenant_id, referrer_id) references inquiry.referrer (tenant_id, id)
  );
  call platform.protect_tenant_table('inquiry.inquiry');
  create index inquiry_contact_idx on inquiry.inquiry (tenant_id, contact_id);
  create index inquiry_open_activity_idx on inquiry.inquiry (tenant_id, last_activity_at, id) where outcome = 'open';
  create index inquiry_referrer_idx on inquiry.inquiry (tenant_id, referrer_id);
  create index inquiry_location_idx on inquiry.inquiry (tenant_id, location_id);

  create table inquiry.first_touch (
    tenant_id        uuid not null default platform.current_tenant_id() references platform.tenant (id),
    inquiry_id       uuid not null,
    provenance       text not null check (provenance = 'captured' or provenance ~ '^imported:[a-z][a-z0-9_]{0,31}$'),
    source_category  text not null check (source_category in ('meta_ads', 'whatsapp_ad', 'google_ads', 'website',
                                          'referral', 'walk_in', 'phone', 'organic_social', 'other', 'unknown')),
    source_id        uuid,
    campaign_id      text check (char_length(campaign_id) <= 100 and campaign_id ~ '^[A-Za-z0-9_.:-]+$'),
    adset_id         text check (char_length(adset_id) <= 100 and adset_id ~ '^[A-Za-z0-9_.:-]+$'),
    ad_id            text check (char_length(ad_id) <= 100 and ad_id ~ '^[A-Za-z0-9_.:-]+$'),
    form_id          text check (char_length(form_id) <= 100 and form_id ~ '^[A-Za-z0-9_.:-]+$'),
    organic          boolean not null default false,
    wa_source_type   text check (char_length(wa_source_type) <= 100 and wa_source_type ~ '^[A-Za-z0-9_.:-]+$'),
    -- when the person first reached the tenant; null when an import does not know it
    first_touch_at   timestamptz,
    captured_at      timestamptz not null,
    primary key (tenant_id, inquiry_id),
    foreign key (tenant_id, inquiry_id) references inquiry.inquiry (tenant_id, id),
    foreign key (tenant_id, source_id) references inquiry.source (tenant_id, id)
  );
  call platform.protect_tenant_table('inquiry.first_touch');

  create table inquiry.first_touch_identifier (
    tenant_id         uuid not null default platform.current_tenant_id() references platform.tenant (id),
    inquiry_id        uuid not null,
    ctwa_clid         text check (char_length(ctwa_clid) <= 500),
    meta_lead_id      text check (char_length(meta_lead_id) <= 500),
    wa_source_url     text check (char_length(wa_source_url) <= 500),
    wa_headline       text check (char_length(wa_headline) <= 500),
    raw_source_value  text check (char_length(raw_source_value) <= 500),
    primary key (tenant_id, inquiry_id),
    foreign key (tenant_id, inquiry_id) references inquiry.inquiry (tenant_id, id)
  );
  call platform.protect_tenant_table('inquiry.first_touch_identifier');

  create table inquiry.stage_change (
    tenant_id       uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id              uuid default uuidv7(),
    inquiry_id      uuid not null,
    from_stage_id   uuid,
    to_stage_id     uuid not null,
    outcome         text not null check (outcome in ('open', 'won', 'lost')),
    outcome_reason  text check (outcome_reason in ('explicit', 'inactivity', 'automation')),
    lost_reason_id  uuid,
    rule_version    integer,
    rule_value      integer,
    origin          text not null check (origin ~ '^[a-z][a-z_]{0,31}$'),
    -- the acting Membership when staff made the change; no key: history outlives a removed Membership
    membership_id   uuid,
    changed_at      timestamptz not null,
    primary key (tenant_id, id),
    foreign key (tenant_id, inquiry_id) references inquiry.inquiry (tenant_id, id),
    foreign key (tenant_id, from_stage_id) references inquiry.stage (tenant_id, id),
    foreign key (tenant_id, to_stage_id) references inquiry.stage (tenant_id, id),
    foreign key (tenant_id, lost_reason_id) references inquiry.lost_reason (tenant_id, id)
  );
  call platform.protect_tenant_table('inquiry.stage_change');
  create index stage_change_inquiry_idx on inquiry.stage_change (tenant_id, inquiry_id, changed_at);

  create table inquiry.referrer_change (
    tenant_id         uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id                uuid default uuidv7(),
    inquiry_id        uuid not null,
    from_referrer_id  uuid,
    to_referrer_id    uuid,
    origin            text not null check (origin ~ '^[a-z][a-z_]{0,31}$'),
    membership_id     uuid,
    changed_at        timestamptz not null,
    primary key (tenant_id, id),
    foreign key (tenant_id, inquiry_id) references inquiry.inquiry (tenant_id, id),
    foreign key (tenant_id, from_referrer_id) references inquiry.referrer (tenant_id, id),
    foreign key (tenant_id, to_referrer_id) references inquiry.referrer (tenant_id, id)
  );
  call platform.protect_tenant_table('inquiry.referrer_change');
  create index referrer_change_inquiry_idx on inquiry.referrer_change (tenant_id, inquiry_id, changed_at);

  -- PADR-018: every link records its method. One Inquiry per Booking Attendee. That the attendee is the Inquiry's
  -- own Contact is checked by the command (a merge leaves the loser's attendee rows where they are).
  create table inquiry.attendee_link (
    tenant_id            uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id                   uuid default uuidv7(),
    inquiry_id           uuid not null,
    booking_attendee_id  uuid not null,
    method               text not null check (method in ('exact', 'auto_matched', 'staff_confirmed')),
    linked_at            timestamptz not null,
    primary key (tenant_id, id),
    unique (tenant_id, booking_attendee_id),
    foreign key (tenant_id, inquiry_id) references inquiry.inquiry (tenant_id, id),
    foreign key (tenant_id, booking_attendee_id) references platform.booking_attendee (tenant_id, id)
  );
  call platform.protect_tenant_table('inquiry.attendee_link');
  create index attendee_link_inquiry_idx on inquiry.attendee_link (tenant_id, inquiry_id);
end
$migration$;

-- Repeatable as written (grants and views are outside the guard on purpose).
-- Review additions (migration-reviewer): an index for every foreign key, so a delete or key change on a referenced row
-- never scans a whole table, and two outcome checks the commands also keep. Outside the guard on purpose so a
-- database that already ran the block above gets them too; repeatable as written.
create index if not exists inquiry_stage_idx on inquiry.inquiry (tenant_id, stage_id);
create index if not exists inquiry_lost_reason_idx on inquiry.inquiry (tenant_id, lost_reason_id)
  where lost_reason_id is not null;
create index if not exists inquiry_assignee_idx on inquiry.inquiry (tenant_id, assignee_membership_id)
  where assignee_membership_id is not null;
create index if not exists first_touch_source_idx on inquiry.first_touch (tenant_id, source_id)
  where source_id is not null;
create index if not exists stage_change_from_idx on inquiry.stage_change (tenant_id, from_stage_id)
  where from_stage_id is not null;
create index if not exists stage_change_to_idx on inquiry.stage_change (tenant_id, to_stage_id);
create index if not exists stage_change_lost_reason_idx on inquiry.stage_change (tenant_id, lost_reason_id)
  where lost_reason_id is not null;
create index if not exists referrer_change_from_idx on inquiry.referrer_change (tenant_id, from_referrer_id)
  where from_referrer_id is not null;
create index if not exists referrer_change_to_idx on inquiry.referrer_change (tenant_id, to_referrer_id)
  where to_referrer_id is not null;

do $checks$
begin
  if not exists (select 1 from pg_constraint where conname = 'inquiry_open_has_no_reason'
                  and conrelid = 'inquiry.inquiry'::regclass) then
    alter table inquiry.inquiry add constraint inquiry_open_has_no_reason
      check (outcome <> 'open' or (outcome_reason is null and lost_reason_id is null));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'inquiry_only_lost_has_lost_reason'
                  and conrelid = 'inquiry.inquiry'::regclass) then
    alter table inquiry.inquiry add constraint inquiry_only_lost_has_lost_reason
      check (outcome = 'lost' or lost_reason_id is null);
  end if;
end
$checks$;

grant usage on schema inquiry to crm_app;
revoke all on inquiry.stage, inquiry.lost_reason, inquiry.source, inquiry.referrer, inquiry.inquiry,
  inquiry.first_touch, inquiry.first_touch_identifier, inquiry.stage_change, inquiry.referrer_change,
  inquiry.attendee_link from crm_app;
-- a stage's category is never updatable: a past outcome cannot move by editing the list
grant select, insert on inquiry.stage to crm_app;
grant update (label, position, is_initial, is_inactivity_target, retired_at, version, updated_at) on inquiry.stage
  to crm_app;
grant select, insert on inquiry.lost_reason to crm_app;
grant update (label, retired_at, version) on inquiry.lost_reason to crm_app;
grant select, insert on inquiry.source to crm_app;
grant update (label, retired_at, version) on inquiry.source to crm_app;
grant select, insert on inquiry.referrer to crm_app;
grant update (status, contact_id, version) on inquiry.referrer to crm_app;
-- id, tenant, created_at and patient_kind are set once
grant select, insert on inquiry.inquiry to crm_app;
grant update (contact_id, location_id, stage_id, outcome, closed_at, outcome_reason, lost_reason_id,
  outcome_rule_version, outcome_rule_value, outcome_workflow_id, outcome_workflow_version, assignee_membership_id,
  referrer_id, last_activity_at, custom_values, version, updated_at) on inquiry.inquiry to crm_app;
-- attribution is write-once
grant select, insert on inquiry.first_touch to crm_app;
grant select, insert, delete on inquiry.first_touch_identifier to crm_app;
grant select, insert on inquiry.stage_change, inquiry.referrer_change, inquiry.attendee_link to crm_app;

-- Published read view (PADR-034): the first ten columns keep their names, types and order; new ones are appended.
-- Union of the proof stub (platform.inquiry) and the real Inquiries. Months in the Location's own time zone.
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
       null::uuid as contact_id,
       'open'::text as outcome,
       null::uuid as stage_id,
       null::timestamptz as closed_at,
       null::date as closed_month,
       null::text as outcome_reason,
       null::integer as outcome_rule_version,
       null::text as source_category,
       null::text as attribution_provenance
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
join platform.location loc on loc.tenant_id = i.tenant_id and loc.id = coalesce(fb.location_id, i.location_id)
union all
select i.tenant_id,
       i.id,
       i.referrer_id,
       i.patient_kind,
       coalesce(fb.location_id, i.location_id),
       date_trunc('month', i.created_at at time zone loc.time_zone)::date,
       fb.first_booked_at,
       date_trunc('month', fb.first_booked_at at time zone loc.time_zone)::date,
       fa.first_attended_at,
       date_trunc('month', fa.first_attended_at at time zone loc.time_zone)::date,
       i.location_id,
       i.contact_id,
       i.outcome,
       i.stage_id,
       i.closed_at,
       date_trunc('month', i.closed_at at time zone loc.time_zone)::date,
       i.outcome_reason,
       i.outcome_rule_version,
       ft.source_category,
       ft.provenance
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

-- Which Inquiry a Booking Attendee is linked to, from either source.
create or replace view platform.rv_inquiry_attendee with (security_invoker = true) as
select tenant_id, inquiry_id, booking_attendee_id from inquiry.attendee_link
union all
select tenant_id, inquiry_id, booking_attendee_id from platform.inquiry_link;
grant select on platform.rv_inquiry_attendee to crm_app;

create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 23';

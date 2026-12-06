--! Previous: sha1:65c059d85562c2261b038d06aa82863749650bb5
--! Hash: sha1:8d6bdbf5f0a65a001c57e2f99822209004f81444
--! Message: M6-10 Contact tags, M6-12 notification types, M7-15 rollup_served, M6-02 deliver_location_id, M7-16 invoice views

-- Write the migration here. Expand/contract only (PADR-025).

-- A timeout in the file as well as in `.gmrc`, so the same statements are bounded when the committed file is
-- applied another way (psql during an incident), as 000042 and 000045 do.
set local lock_timeout = '5s';

-- ---------------------------------------------------------------------------------------------------------------
-- LOCK ORDER (migration review 2026-12-06, M1). Everything here runs in ONE transaction, so every lock taken is
-- held until commit. The view replaces below are catalog-only and take milliseconds of their own, but each one
-- must WAIT for readers to finish: `rv_invoice_visit` is read by report routes (10 s limit) and rollup recomputes
-- (30 s statement timeout), either of which can hold it for longer than this file's 5 s lock_timeout.
--
-- So they go FIRST, while this transaction holds nothing else. Taking them last, after the `platform.work_item`
-- block had ACCESS EXCLUSIVE on the work queue, meant up to 5 s of waiting with the hottest table in the system
-- locked - and every enqueue happens inside a business transaction, so that is stalled writes across the whole
-- application. The `work_item` block is therefore LAST, immediately before `schema_version()`, and the cheap
-- configuration tables sit in between.
-- ---------------------------------------------------------------------------------------------------------------

-- ---------------------------------------------------------------------------------------------------------------
-- M7-16: the link method on the two revenue read views, and a Contact-level invoice view for lifetime value.
--
-- Views only. Nothing is added to a table and nothing is backfilled: all three columns are already in the tables
-- underneath and were simply not published (PADR-034: a module reads another's data only through a published read
-- view, so a reader that cannot see HOW a row was linked cannot judge the number it is shown).
--
-- `create or replace view` can only APPEND columns, which is all this does, so a running release keeps reading the
-- same columns in the same places and no reader has to be switched over. The views carry `security_invoker = true`
-- as before: row level security applies as the caller, never as the view's owner.
--
-- 1. `rv_inquiry_attendee` publishes `method` ('exact', 'auto_matched', 'staff_confirmed') and `linked_at`. A
--    revenue figure that rests on an auto-matched link is worth less than one that rests on an exact link, and
--    until now a report could not tell the difference.
-- 2. `rv_invoice_visit` publishes `link_method`: 'direct' when the invoice's own Booking is the visit it counts in,
--    'rebooked' when a cancelled Booking handed its invoices to the Booking that replaced it (the `coalesce` that
--    was already here, now visible). `source_booking_id` is the Booking the invoice is actually filed against, so
--    a reader can see the hand-over rather than guess at it.
-- 3. `rv_contact_invoice` is new: one row per invoice, with the Contact it belongs to when that can be said
--    WITHOUT inventing anything. A Booking with exactly one Attendee has one Contact, so the invoice is that
--    Contact's. A group Booking's invoice belongs to several people and this platform does not know how to divide
--    money between them, so `contact_id` is null and `link_method` says 'group_booking'. Lifetime value counts the
--    first kind; the second is reported as unattributed revenue instead of being split or dropped in silence.
--    `attendee_count` is published so a reader can see how much revenue is in that second kind, and
--    `booking_attendee_id` so a report can follow the single Attendee to the Inquiry its attendance is linked to
--    (`rv_inquiry_attendee`) without joining a table it does not own.
--
--    An invoice with no Booking at all never appears here, exactly as it never appears in `rv_invoice_visit`: it
--    has no visit, so it has no month and no Location to be counted in. That revenue is invisible to every report
--    keyed by (month, Location); it is named as a known gap in `docs/build/TASKS-M7.md` rather than placed in a
--    cell it does not belong to.
--
-- Repeatable as written, and outside a guard on purpose (as the view blocks of 000009 and 000023 are), so a
-- database that has already run the blocks above gets these too.
-- ---------------------------------------------------------------------------------------------------------------
create or replace view platform.rv_inquiry_attendee with (security_invoker = true) as
select tenant_id, inquiry_id, booking_attendee_id, method, linked_at from inquiry.attendee_link;
grant select on platform.rv_inquiry_attendee to crm_app;

create or replace view platform.rv_invoice_visit with (security_invoker = true) as
select v.tenant_id,
       v.id as invoice_id,
       v.amount_minor,
       v.currency,
       eb.id as booking_id,
       eb.location_id,
       eb.starts_at as visit_at,
       date_trunc('month', eb.starts_at at time zone loc.time_zone)::date as visit_month,
       case when ob.rebooked_booking_id is null then 'direct' else 'rebooked' end as link_method,
       ob.id as source_booking_id
from platform.invoice v
join platform.booking ob on ob.tenant_id = v.tenant_id and ob.id = v.booking_id
join platform.booking eb on eb.tenant_id = ob.tenant_id and eb.id = coalesce(ob.rebooked_booking_id, ob.id)
join platform.location loc on loc.tenant_id = eb.tenant_id and loc.id = eb.location_id;
grant select on platform.rv_invoice_visit to crm_app;

create or replace view platform.rv_contact_invoice with (security_invoker = true) as
select v.tenant_id,
       v.invoice_id,
       v.amount_minor,
       v.currency,
       v.booking_id,
       v.location_id,
       v.visit_at,
       v.visit_month,
       a.n as attendee_count,
       case when a.n = 1 then 'single_attendee'
            when a.n = 0 then 'no_attendee'
            else 'group_booking' end as link_method,
       case when a.n = 1 then a.contact_id end as contact_id,
       case when a.n = 1 then a.booking_attendee_id end as booking_attendee_id
from platform.rv_invoice_visit v
join lateral (
  -- A CANCELLED Attendee is not one of the people this money is for (migration review 2026-12-06, L1). Counting
  -- them made a Booking of one real patient plus one cancellation read as a group Booking, so that invoice was
  -- reported as unattributed revenue and the `groupBooking` count was too high. A `no_show` IS counted: the
  -- appointment was theirs and the money is theirs. `n = 0` gets its own label rather than being called a group,
  -- because no group exists: there is nobody to divide the money between.
  --
  -- Ordered, so the single-attendee case is one deterministic Contact and not "whichever row came back first".
  select count(*)::int as n,
         (array_agg(ba.contact_id order by ba.contact_id))[1] as contact_id,
         (array_agg(ba.id order by ba.contact_id))[1] as booking_attendee_id
  from platform.booking_attendee ba
  where ba.tenant_id = v.tenant_id and ba.booking_id = v.booking_id
    and ba.status <> 'cancelled') a on true;
grant select on platform.rv_contact_invoice to crm_app;

-- ---------------------------------------------------------------------------------------------------------------
-- M6-12 part 1: the two changes to `platform.workflow`, taken before the TABLE blocks (migration review,
-- 2026-12-04; the view block above went ahead of it on 2026-12-06, see LOCK ORDER). They need ACCESS EXCLUSIVE on
-- that table; the tag block below takes SHARE ROW EXCLUSIVE on `contact.contact` when it creates its foreign key,
-- and holding that while waiting here would stall every write to Contacts for the whole lock timeout.
-- `platform.workflow` holds configuration only, so the lock itself is cheap.
-- ---------------------------------------------------------------------------------------------------------------
do $m612workflow$
begin
  -- which notification type this workflow IS; null for every ordinary tenant workflow
  alter table platform.workflow add column if not exists system_type text
    check (system_type ~ '^[a-z][a-z0-9_]{2,40}$');
  -- one protected workflow per type per tenant (a partial unique index: ordinary workflows are unaffected)
  create unique index if not exists workflow_one_per_system_type
    on platform.workflow (tenant_id, system_type) where system_type is not null;
end
$m612workflow$;

-- ---------------------------------------------------------------------------------------------------------------
-- M6-10 slice 3: Contact tags (PADR-086, ACCEPTED by the owner 2026-12-03). Expand only: two new tables, no
-- existing table is touched, so an older release keeps running unchanged while this is applied.
--
-- A tag is a label from a closed list the tenant keeps (point 1). Staff and workflows only ever attach or remove an
-- existing tag ID, so no free text and no personal data can reach a Contact through a tag. The LABEL is tenant
-- configuration (like a choice option's label) and never goes to the feed, an event, the audit data or a log line.
-- ---------------------------------------------------------------------------------------------------------------
do $m610tags$
begin
  -- re-runnable: graphile-migrate applies current.sql again on every watch, and the two tables are made in one step
  if to_regclass('contact.contact_tag') is not null then
    return;
  end if;

  create table contact.tag_definition (
    tenant_id  uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id         uuid not null default uuidv7(),
    -- the stable code automations and imports name; lower-case, never a label and never a person's words
    code       text not null check (code ~ '^[a-z][a-z0-9_]{1,62}$'),
    label      text not null check (length(label) between 1 and 60),
    -- retired: it can no longer be added, but Contacts that carry it keep it (point 1: never deleted while in use)
    retired    boolean not null default false,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    primary key (tenant_id, id),
    unique (tenant_id, code)
  );
  call platform.protect_tenant_table('contact.tag_definition');
  grant select, insert on contact.tag_definition to crm_app;
  -- only the label and the retired flag may be rewritten: a code other systems already name never changes under them
  grant update (label, retired, updated_at) on contact.tag_definition to crm_app;

  create table contact.contact_tag (
    tenant_id       uuid not null default platform.current_tenant_id() references platform.tenant (id),
    contact_id      uuid not null,
    tag_id          uuid not null,
    added_at        timestamptz not null,
    -- the origin that attached it (`user`, `automation`, `import` ...): a code, so a tag's provenance is readable
    added_by_origin text not null check (added_by_origin ~ '^[a-z][a-z_]{1,30}$'),
    -- (tenant, contact, tag) as the primary key IS the uniqueness of point 1 and the (tenant, contact) index of
    -- point 11 at the same time: reading a Contact's tags is a prefix scan of this key, so no second index is made.
    primary key (tenant_id, contact_id, tag_id),
    foreign key (tenant_id, contact_id) references contact.contact (tenant_id, id),
    foreign key (tenant_id, tag_id) references contact.tag_definition (tenant_id, id)
  );
  -- the other direction (point 11): "who carries this tag", for the Contact-list filter and a saved view's audience
  create index contact_tag_by_tag on contact.contact_tag (tenant_id, tag_id, contact_id);
  call platform.protect_tenant_table('contact.contact_tag');
  -- insert and delete, no update: a tag is attached or taken off, never rewritten in place. Erasure (PADR-086 point
  -- 6) deletes the person's rows through this same grant, inside the erasure transaction.
  grant select, insert, delete on contact.contact_tag to crm_app;
end
$m610tags$;

-- ---------------------------------------------------------------------------------------------------------------
-- M6-12: notification types as protected system workflows (PADR-062, 046, 047). Expand only: one nullable column
-- on `platform.workflow` and three new tables. An older release ignores the column and keeps running.
--
-- A notification type is PLATFORM-defined (confirmation, reminder, same-day reminder, reschedule notice,
-- cancellation notice). A tenant edits the wording (an approved template), the timing within bounds and the
-- Locations - never the trigger, which is why the workflow that runs it is marked `system_type` and the ordinary
-- workflow edit and publish routes refuse it. Per type: one switch with a start time T, off by default; the
-- admin's recorded confirmation that the old sender is off; one previewed backfill at T; and, after a switch-off,
-- the time it went off, so the rollback list can say which messages fell due while it was off.
-- ---------------------------------------------------------------------------------------------------------------
do $m612notify$
begin
  if to_regclass('platform.notification_type') is not null then return; end if;
  -- `platform.workflow`'s own two changes are at the top of this file, ahead of the tag block's locks

  create table platform.notification_type (
    tenant_id uuid not null default platform.current_tenant_id() references platform.tenant (id),
    type_code text not null check (type_code ~ '^[a-z][a-z0-9_]{2,40}$'),
    -- off by default (PADR-062): a new tenant sends nothing until an admin switches a type on
    enabled boolean not null default false,
    -- T: the moment the type starts sending. Nothing is sent before it, not even for a booking made after the switch
    start_at timestamptz,
    -- the admin's recorded confirmation that the OLD sender of this type (Unite, the front desk) is off. Exactly one
    -- sender per type (Q-016), and the confirmation is what makes that a decision somebody made, not an assumption
    old_sender_off_at timestamptz,
    old_sender_off_by uuid,
    -- the wording: an approved template by name and language, never message text in this table
    template_name text check (length(template_name) between 1 and 200),
    template_language text check (template_language ~ '^[a-z]{2}(_[A-Z]{2})?$'),
    -- the timing, within the bounds the platform sets per type (checked in code, which knows each type's bounds)
    offset_minutes integer not null default 0 check (offset_minutes between -20160 and 20160),
    -- the protected system workflow that runs this type, once it has been switched on
    workflow_id uuid,
    -- the one previewed backfill at T (PADR-062): set the first time it runs, so a second run arms nothing more
    backfill_armed_at timestamptz,
    backfill_armed_runs integer check (backfill_armed_runs >= 0),
    -- when it was last switched off, for the rollback list ("which messages fell due while it was off")
    switched_off_at timestamptz,
    version integer not null default 1,
    created_at timestamptz not null,
    updated_at timestamptz not null,
    primary key (tenant_id, type_code),
    foreign key (tenant_id, workflow_id) references platform.workflow (tenant_id, id),
    -- a type that is on must know its wording, its start time and that the old sender is off
    constraint notification_type_on_is_complete check (
      not enabled or (template_name is not null and template_language is not null
                      and start_at is not null and old_sender_off_at is not null)
    )
  );
  call platform.protect_tenant_table('platform.notification_type');
  grant select, insert, update on platform.notification_type to crm_app;

  -- the Locations a type sends for; no row for a type means every Location of the tenant
  create table platform.notification_type_location (
    tenant_id   uuid not null default platform.current_tenant_id() references platform.tenant (id),
    type_code   text not null,
    location_id uuid not null,
    primary key (tenant_id, type_code, location_id),
    foreign key (tenant_id, type_code) references platform.notification_type (tenant_id, type_code),
    foreign key (tenant_id, location_id) references platform.location (tenant_id, id)
  );
  call platform.protect_tenant_table('platform.notification_type_location');
  grant select, insert, delete on platform.notification_type_location to crm_app;

  -- the duplicate watch (PADR-062): staff mark a thread "the patient got this twice"; the admin sees the count per
  -- type. Ids and a time only - never the message, never what the patient said
  create table platform.notification_duplicate_flag (
    tenant_id       uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id              uuid not null default uuidv7(),
    type_code       text not null check (type_code ~ '^[a-z][a-z0-9_]{2,40}$'),
    conversation_id uuid not null,
    -- the Membership that flagged it, or null when the platform did; never a name
    flagged_by      uuid,
    flagged_at      timestamptz not null,
    primary key (tenant_id, id),
    -- one flag per type per thread: a second tap is the same report, not a second patient
    unique (tenant_id, type_code, conversation_id)
  );
  call platform.protect_tenant_table('platform.notification_duplicate_flag');
  -- no DELETE: a flag is the duplicate watch's own record of a report, and nothing withdraws one. A grant the
  -- code does not use can only let a bug lower the count the clinic is judged by (migration review, 2026-12-04).
  grant select, insert on platform.notification_duplicate_flag to crm_app;
end
$m612notify$;

-- -----------------------------------------------------------------------------------------------------------------
-- M7-15: the served-version pointer (PADR-052; A6 gap (d)). Written on branch `m7-19-version-marker` as its own
-- committed migration 000045, but M6-07's loop protection had already taken that number (67a9d3d) and two
-- migrations cannot share a slot. The owner decided on 2026-12-04 to fold this table into the pending migration
-- rather than give it a slot of its own, so it rides along in this one.
--
-- Expand only: one NEW table, nothing existing is touched. An older build keeps working unchanged: it never reads
-- this table and keeps reading its own version's rows. `lock_timeout` is set once at the top of this file.
-- -----------------------------------------------------------------------------------------------------------------
do $m715served$
begin
  -- re-runnable: graphile-migrate applies current.sql again on every watch
  if to_regclass('platform.rollup_served') is not null then
    return;
  end if;

  -- A pointer per tenant and kind: which definition version of each rollup kind this tenant's reports are served
  -- from. A full rebuild under a higher definition version moves it in the same transaction that ends the rebuild;
  -- until then readers keep the old version's rows. No backfill here: a migration runs as crm_owner under FORCE row
  -- level security and cannot see tenant rows. A missing pointer is read in code as "the highest version that has
  -- rows, or the code's version when there are none", and the first write under a higher version records the
  -- pointer first.
  create table platform.rollup_served (
    tenant_id      uuid not null default platform.current_tenant_id() references platform.tenant (id),
    kind           text not null check (kind ~ '^[a-z][a-z0-9_.]{0,63}$'),
    served_version integer not null check (served_version >= 1),
    switched_at    timestamptz not null,
    primary key (tenant_id, kind)
  );
  call platform.protect_tenant_table('platform.rollup_served');
  -- UPDATE as well as INSERT: a completed rebuild MOVES the pointer forward. No DELETE - a pointer is never
  -- withdrawn, only moved, and a grant the code does not use could only let a bug hide a tenant's numbers.
  grant select, insert, update on platform.rollup_served to crm_app;
end
$m715served$;

-- ---------------------------------------------------------------------------------------------------------------
-- M6-02: the scope the route checked, carried on the work item (PADR-074 Decision 3, the permission half).
--
-- The delivery fence re-asks for the kind's declared permission, but it asked tenant-wide, so a person who holds
-- the right for ONE Location - the usual setup for clinic staff - was read as no longer holding it and their
-- result was withheld although nothing had been taken away. The item now carries the Location its route checked,
-- and the fence passes that same Location to the one enforcement point.
--
-- Expand only, and metadata-only on a hot table: a nullable column with no default has never rewritten a table
-- in any PostgreSQL this project supports, so this takes ACCESS EXCLUSIVE for an instant, not for a scan (it is
-- the NON-null default that needed PostgreSQL 11, and this column has no default at all). Null
-- means "tenant-wide", which is how every item written by an older release reads - exactly today's behaviour, so
-- a rolling deploy needs no backfill.
--
-- No foreign key to `location` on purpose: the queue holds IDs only, and a Location that is gone must not be able
-- to refuse a delete or stall erasure. A dangling ID simply fails the permission check, so the fence fails closed.
-- ---------------------------------------------------------------------------------------------------------------
do $m602scope$
begin
  alter table platform.work_item add column if not exists deliver_location_id uuid;
end
$m602scope$;

-- The schema this migration leaves behind. EVERY block above is ONE migration (graphile-migrate commits the whole
-- of current.sql as one file), so they all share one number: the next after the newest committed one, 000045.
-- The build's `SUPPORTED_SCHEMA` is raised to {min: 46, latest: 46}: this build WRITES `contact.contact_tag`,
-- `platform.notification_type` and `platform.work_item.deliver_location_id`, which schema 45 and below do not
-- have, so it cannot run against them (the same reason 000041 and 000045 raised `min`, not only `latest`). The
-- M7-16 views raise it for a second reason: this build READS `rv_contact_invoice`, `link_method` and `method`,
-- which schema 45 does not publish.
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 46';

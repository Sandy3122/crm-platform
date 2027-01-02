--! Previous: sha1:4a67179f4aa03f0562383f1a29f75ed32434d4f8
--! Hash: sha1:8b2aa39b2e4035969d19a988be15cb2dc7aa2399
--! Message: M15-L Lead log (PADR-106)

-- Write the migration here. Expand/contract only (PADR-025).
--
-- M15-L1 and L2 (PADR-106, the lead log; owner 2026-12-31): what each lead attempt made, and the attempts that never got in.
--  * inbound.inbox: three nullable columns, written in the same update that sets `lead_outcome`: `inquiry_id` (the lead it made or
--    joined; no foreign key, as the other ids on the inbox: the read shows a lead that is gone as gone), `contact_new` (the customer
--    was made for it) and `placement` (the field NAMES of what arrived, each with where it went; a name that looks personal is never
--    stored, at most 200 items and 16 KiB). The outcome list grows by `already_here` (a Meta lead whose Lead was already here) and
--    `linked` (a WhatsApp chat that joined the person's open lead).
--  * inbound.intake_count: NEW tenant table. Attempts refused or dropped before an inbox row existed (spam drops, refusals), per
--    owner (a hosted form or a lead source), reason code and hour: ids, codes and counts only. Purged at 90 days by the existing
--    hosted-answers purge kind. crm_app may select, insert, update the count and delete.
--  * Two partial indexes for the log: the inbox rows of the lead systems by time, and the inbox processing items by entry.
-- Expand only and re-runnable. Code of schema 108 never reads the new columns or table and never writes the new outcomes. The new
-- build asks `platform.schema_version() >= 109` once (leadLogReady) before it names any of them: below that it writes and reads as
-- before, so SUPPORTED_SCHEMA.min may stay 108.
-- No backfill: older rows show no lead link and no fields.
-- Locks: ADD COLUMN without a default changes the catalogue only; each CHECK is added NOT VALID and validated afterwards. The
-- indexes are built here, not concurrently: every deployment holds one small business (owner, 2026-12-31). A guard stops the
-- migration when inbound.inbox or platform.work_item is over 256 MB (build that index concurrently in a file of its own then), or
-- when an earlier concurrent build left the index invalid.
-- Give up loudly rather than queue.
set local lock_timeout = '5s';

-- ---- the guard, first (a catalogue read), before any lock on the tables it measures ----------------------------------------
do $m15_l_size$
declare
  t record;
begin
  for t in select * from (values
             ('inbound.inbox', 'inbound.inbox_lead_log'),
             ('platform.work_item', 'platform.work_item_inbox_ref')
           ) as v (tbl, idx)
  loop
    if to_regclass(t.idx) is not null then
      if not exists (select 1 from pg_index x where x.indexrelid = to_regclass(t.idx) and x.indisvalid) then
        raise exception 'm15-l: % is invalid: run "drop index concurrently if exists %" outside a transaction, then again',
          t.idx, t.idx;
      end if;
    elsif pg_relation_size(t.tbl::regclass) > 256 * 1024 * 1024 then
      raise exception 'm15-l: % is over 256 MB: build % concurrently in a file of its own', t.tbl, t.idx;
    end if;
  end loop;
end
$m15_l_size$;

-- ---- inbound.inbox: what each attempt made ---------------------------------------------------------------------------------
alter table inbound.inbox
  add column if not exists inquiry_id uuid,
  add column if not exists contact_new boolean,
  add column if not exists placement jsonb;

do $m15_l_inbox$
declare
  parts text[] := '{}';
  r record;
begin
  -- the outcome list grows: the new check in, the old one out, in one alter table (as 000086)
  if not exists (select 1 from pg_constraint where conname = 'inbox_lead_outcome_known_v2'
                  and conrelid = 'inbound.inbox'::regclass) then
    parts := parts || ('add constraint inbox_lead_outcome_known_v2 check (lead_outcome is null or lead_outcome in '
      || '(''created'', ''erased'', ''dismissed'', ''already_here'', ''linked'')) not valid');
  end if;
  if exists (select 1 from pg_constraint where conname = 'inbox_lead_outcome_known'
              and conrelid = 'inbound.inbox'::regclass) then
    parts := parts || 'drop constraint inbox_lead_outcome_known'::text;
  end if;
  for r in
    select * from (values
      -- names only: an array of {name, placed_as} objects, small
      ('inbox_placement_shape',
       'check (placement is null or (jsonb_typeof(placement) = ''array'' and jsonb_array_length(placement) <= 201 '
         || 'and pg_column_size(placement) <= 32768))'),
      -- a lead only for an outcome that made or joined one
      ('inbox_inquiry_outcome',
       'check (inquiry_id is null or lead_outcome in (''created'', ''already_here'', ''linked''))'),
      ('inbox_contact_new_outcome',
       'check (contact_new is null or lead_outcome in (''created'', ''already_here'', ''linked''))')
    ) as w (name, def)
  loop
    if not exists (select 1 from pg_constraint where conname = r.name and conrelid = 'inbound.inbox'::regclass) then
      parts := parts || format('add constraint %I %s not valid', r.name, r.def);
    end if;
  end loop;
  if cardinality(parts) > 0 then
    execute 'alter table inbound.inbox ' || array_to_string(parts, ', ');
  end if;
end
$m15_l_inbox$;
alter table inbound.inbox validate constraint inbox_lead_outcome_known_v2;
alter table inbound.inbox validate constraint inbox_placement_shape;
alter table inbound.inbox validate constraint inbox_inquiry_outcome;
alter table inbound.inbox validate constraint inbox_contact_new_outcome;

grant update (inquiry_id, contact_new, placement) on inbound.inbox to crm_app;

-- ---- inbound.intake_count: the attempts that never got an inbox row, per hour -------------------------------------------
do $m15_l_count$
begin
  if to_regclass('inbound.intake_count') is not null then
    return;
  end if;

  create table inbound.intake_count (
    tenant_id   uuid not null default platform.current_tenant_id() references platform.tenant (id),
    -- the hosted form or the lead source it came to (an id only; no foreign key: a count names nothing it needs)
    owner_kind  text not null check (owner_kind in ('hosted_form', 'lead_source')),
    owner_id    uuid not null,
    -- a code (honeypot, too_fast, not_identified, bad_signature, paused, too_large, rate_limited, ...)
    reason      text not null check (reason ~ '^[a-z][a-z0-9_]{0,39}$'),
    -- the start of the hour (UTC)
    hour        timestamptz not null check (extract(epoch from hour)::bigint % 3600 = 0),
    count       integer not null check (count > 0),
    primary key (tenant_id, owner_kind, owner_id, reason, hour)
  );
  call platform.protect_tenant_table('inbound.intake_count');
  -- the log's read by time, and the purge
  create index intake_count_hour on inbound.intake_count (tenant_id, hour desc);
end
$m15_l_count$;

revoke all on inbound.intake_count from crm_app;
grant select, insert, delete on inbound.intake_count to crm_app;
grant update (count) on inbound.intake_count to crm_app;

-- ---- the log's indexes (their guard is at the top) -------------------------------------------------------------------------
-- the inbox rows the log lists, newest first: the lead systems, and any other entry that made or joined a lead
create index if not exists inbox_lead_log
  on inbound.inbox (tenant_id, received_at desc, id desc)
  where system in ('hosted_form', 'lead_webhook', 'meta_leadgen') or lead_outcome is not null;
-- an entry's processing items (the lead attention list and the log join on it)
create index if not exists work_item_inbox_ref
  on platform.work_item (tenant_id, ref_id)
  where kind = 'inbound.process_inbox';


-- ============================================================================================================================
-- Schema 109 (SUPPORTED_SCHEMA { min: 108, latest: 109 }): the build names a new column or the new table only after
-- `platform.schema_version() >= 109` (leadLogReady).
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 109';

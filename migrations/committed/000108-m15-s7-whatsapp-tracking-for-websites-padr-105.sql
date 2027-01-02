--! Previous: sha1:9248a39b5f741022785d6071a092c6f3a2922254
--! Hash: sha1:4a67179f4aa03f0562383f1a29f75ed32434d4f8
--! Message: M15-S7 WhatsApp tracking for websites (PADR-105)

-- Write the migration here. Expand/contract only (PADR-025).
--
-- M15-S7 (PADR-105, accepted by the owner 2026-12-30): WhatsApp tracking for websites.
--  * inbound.website: the website's WhatsApp mode (`marked` today's data-crm-whatsapp links only, the default; `auto` the
--    script finds WhatsApp links itself; `site_id` the website already puts its own visitor id in the message), the
--    business's WhatsApp numbers, where the script reads the site's own id and its pattern (checked by
--    src/platform/inbound/site-id-pattern.ts; the check here is only the floor), and two times for the live check (the last
--    WhatsApp click stored, the last chat matched). Nothing about a visitor.
--  * inbound.whatsapp_site_visit: NEW. A click on a WhatsApp link of a website in `site_id` mode: keyed HMAC-SHA-256 of (website, id),
--    never the id itself, with the cleaned visit, at most 7 days; up to 3 per id (the code keeps the newest). Taken (deleted) by
--    the message that carries the id; an unused one is deleted by the existing purge kind (inbound.purge_whatsapp_taps).
--    crm_app may select, insert and delete, never update. Not exported (it lives 7 days, as inbound.whatsapp_tap).
--  * conversation.conversation_identifier and inquiry.first_touch_identifier: the matched site id (`site_visitor_id`) and the
--    used code (`whatsapp_ref`), shown to staff; filled or emptied, never changed into another value (a trigger, every role).
--    Erased with their rows. The lead also gets its New / Returning label (`returning_kind`, `same_visitor_lead_id`, owner-requested
--    2026-12-30), written with the lead; afterwards it may only be emptied (a trigger, every role).
--  * conversation.conversation_visit: `visitor_id`, the tracking script's visitor id of the joined visit, so an earlier chat of
--    the same visitor can be found (inquiry.touch already has it for leads).
--  * Four partial indexes for "seen before": the site id on both identifier tables and the visitor id on conversation_visit and
--    inquiry.touch; and one on same_visitor_lead_id, for the erasure that empties a label naming the erased lead.
-- Expand only and re-runnable. Code of schema 107 never reads the new table or columns; its inserts leave the new columns empty
-- and its updates of the identifier rows never name them. The new build asks `platform.schema_version() >= 108` once
-- (websiteWhatsappReady) before it names any new column: below that, a website reads as `marked`, a WhatsApp change is refused
-- and the erasure leaves the label alone, so SUPPORTED_SCHEMA.min may stay 107.
-- No backfill: conversation_visit.visitor_id of older rows stays empty (no WhatsApp number is connected yet anywhere, so the
-- table is empty in every deployment).
-- Locks: ADD COLUMN with a constant default or none changes the catalogue only, but its ACCESS EXCLUSIVE lock (waited for at most
-- lock_timeout) is held until this migration commits; each CHECK is added NOT VALID and validated afterwards. The size guard runs
-- first, before any of those locks. The indexes on the new columns are partial over values
-- that are all still null (nothing to index), but each build still reads its whole table under a SHARE lock: a guard stops
-- the migration when inquiry.touch, inquiry.first_touch_identifier, conversation.conversation_identifier or
-- conversation.conversation_visit is over 256 MB
-- (build that index concurrently in a file of its own then), or when an earlier concurrent build left the index invalid.
-- inbound.website is locked early: the foreign key of the new inbound.whatsapp_site_visit takes a SHARE ROW EXCLUSIVE lock on it
-- when the table is made (near the top); its own new columns and checks come last, just before the version.
-- Give up loudly rather than queue.
set local lock_timeout = '5s';

-- ---- "seen before": the guard, first (a catalogue read), before any lock on the tables it measures -------------------------
-- Partial indexes on plain columns (an expression index is not searched under row level security). Every value of the three new
-- columns is null now, so nothing is indexed, but each build reads its table. The guard, for each index on a table that may be
-- large: an index that is there must be valid (a failed concurrent build leaves an invalid one that `if not exists` skips, as
-- 000088 checks), and a missing one is built here only while its table is at most 256 MB.
do $m15_s7_size$
declare
  t record;
begin
  for t in select * from (values
             ('inquiry.touch', 'inquiry.touch_visitor'),
             ('inquiry.first_touch_identifier', 'inquiry.first_touch_identifier_site_visitor'),
             ('inquiry.first_touch_identifier', 'inquiry.first_touch_identifier_same_visitor'),
             ('conversation.conversation_identifier', 'conversation.conversation_identifier_site_visitor'),
             ('conversation.conversation_visit', 'conversation.conversation_visit_visitor')
           ) as v (tbl, idx)
  loop
    if to_regclass(t.idx) is not null then
      if not exists (select 1 from pg_index x where x.indexrelid = to_regclass(t.idx) and x.indisvalid) then
        raise exception 'm15-s7: % is invalid: run "drop index concurrently if exists %" outside a transaction, then again',
          t.idx, t.idx;
      end if;
    elsif pg_relation_size(t.tbl::regclass) > 256 * 1024 * 1024 then
      raise exception 'm15-s7: % is over 256 MB: build % concurrently in a file of its own', t.tbl, t.idx;
    end if;
  end loop;
end
$m15_s7_size$;

-- ---- inbound.whatsapp_site_visit: the visit of a click, under the fingerprint of the site's own id -----------------------
do $m15_s7_visit$
begin
  if to_regclass('inbound.whatsapp_site_visit') is not null then
    return;
  end if;

  create table inbound.whatsapp_site_visit (
    tenant_id   uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id          uuid not null default uuidv7(),
    website_id  uuid not null,
    -- keyed HMAC-SHA-256 of the website id and the site's own visitor id; the id itself is never stored here
    id_hash     bytea not null check (octet_length(id_hash) = 32),
    -- the cleaned visit (only the names the business keeps), as inbound.whatsapp_tap
    visit       jsonb not null check (jsonb_typeof(visit) = 'object' and pg_column_size(visit) <= 16384),
    created_at  timestamptz not null default now(),
    expires_at  timestamptz not null,
    primary key (tenant_id, id),
    constraint whatsapp_site_visit_expiry check (expires_at > created_at and expires_at <= created_at + interval '7 days'),
    -- crm_app never deletes a website, and offboarding deletes children first; a website removed otherwise takes these along
    foreign key (tenant_id, website_id) references inbound.website (tenant_id, id) on delete cascade
  );
  call platform.protect_tenant_table('inbound.whatsapp_site_visit');
  -- the message's look-up (the newest before it) and the "at most 3 per id"
  create index whatsapp_site_visit_hash on inbound.whatsapp_site_visit (tenant_id, id_hash, created_at);
  -- the deletion of unused ones
  create index whatsapp_site_visit_expires on inbound.whatsapp_site_visit (tenant_id, expires_at);
  -- the foreign key, and the count of a website's waiting visits
  create index whatsapp_site_visit_website on inbound.whatsapp_site_visit (tenant_id, website_id, created_at);
end
$m15_s7_visit$;

revoke all on inbound.whatsapp_site_visit from crm_app;
grant select, insert, delete on inbound.whatsapp_site_visit to crm_app;

-- ---- the code or id on a chat and a lead, and the lead's New / Returning label ---------------------------------------------
-- in the order the app locks them (joinConversationVisit: the visit row, then the chat's identifier row, then the lead's)
alter table conversation.conversation_visit
  add column if not exists visitor_id text;
alter table conversation.conversation_identifier
  add column if not exists site_visitor_id text,
  add column if not exists whatsapp_ref text;
alter table inquiry.first_touch_identifier
  add column if not exists site_visitor_id text,
  add column if not exists whatsapp_ref text,
  add column if not exists returning_kind text,
  add column if not exists same_visitor_lead_id uuid;

do $m15_s7_checks$
begin
  if not exists (select 1 from pg_constraint where conname = 'conversation_identifier_site_marks_check'
                  and conrelid = 'conversation.conversation_identifier'::regclass) then
    alter table conversation.conversation_identifier add constraint conversation_identifier_site_marks_check check (
      (site_visitor_id is null or site_visitor_id ~ '^[A-Za-z0-9._:-]{6,100}$')
      and (whatsapp_ref is null or whatsapp_ref ~ '^[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$')
    ) not valid;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'first_touch_identifier_site_marks_check'
                  and conrelid = 'inquiry.first_touch_identifier'::regclass) then
    alter table inquiry.first_touch_identifier add constraint first_touch_identifier_site_marks_check check (
      (site_visitor_id is null or site_visitor_id ~ '^[A-Za-z0-9._:-]{6,100}$')
      and (whatsapp_ref is null or whatsapp_ref ~ '^[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$')
      and (returning_kind is null or returning_kind in ('new', 'known_number', 'same_visitor'))
      -- the earlier lead is named only for "same website visitor"
      and (same_visitor_lead_id is null or returning_kind = 'same_visitor')
    ) not valid;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'conversation_visit_visitor_check'
                  and conrelid = 'conversation.conversation_visit'::regclass) then
    -- as inquiry.touch.visitor_id (000083)
    alter table conversation.conversation_visit add constraint conversation_visit_visitor_check check (
      visitor_id is null or visitor_id ~ '^[A-Za-z0-9_-]{1,64}$'
    ) not valid;
  end if;
end
$m15_s7_checks$;
alter table conversation.conversation_identifier validate constraint conversation_identifier_site_marks_check;
alter table inquiry.first_touch_identifier validate constraint first_touch_identifier_site_marks_check;
alter table conversation.conversation_visit validate constraint conversation_visit_visitor_check;

-- A matched id and a used code may be filled or emptied (an erasure deletes the row anyway), never changed into another value,
-- for every role: what staff look up in the other tracker is the value the message carried. A restore and a move INSERT
-- their rows, which these triggers do not see.
create or replace function conversation.site_marks_fill_only() returns trigger
  language plpgsql
  set search_path = pg_catalog
  as $$
begin
  if (old.site_visitor_id is not null and new.site_visitor_id is not null and new.site_visitor_id is distinct from old.site_visitor_id)
     or (old.whatsapp_ref is not null and new.whatsapp_ref is not null and new.whatsapp_ref is distinct from old.whatsapp_ref) then
    raise exception 'a website visitor id or reference may only be filled or emptied' using errcode = 'check_violation';
  end if;
  return new;
end
$$;
revoke all on function conversation.site_marks_fill_only() from public;
drop trigger if exists conversation_identifier_site_marks_fill_only on conversation.conversation_identifier;
create trigger conversation_identifier_site_marks_fill_only
  before update of site_visitor_id, whatsapp_ref on conversation.conversation_identifier
  for each row execute function conversation.site_marks_fill_only();

create or replace function inquiry.site_marks_fill_only() returns trigger
  language plpgsql
  set search_path = pg_catalog
  as $$
begin
  if (old.site_visitor_id is not null and new.site_visitor_id is not null and new.site_visitor_id is distinct from old.site_visitor_id)
     or (old.whatsapp_ref is not null and new.whatsapp_ref is not null and new.whatsapp_ref is distinct from old.whatsapp_ref) then
    raise exception 'a website visitor id or reference may only be filled or emptied' using errcode = 'check_violation';
  end if;
  return new;
end
$$;
revoke all on function inquiry.site_marks_fill_only() from public;
drop trigger if exists first_touch_identifier_site_marks_fill_only on inquiry.first_touch_identifier;
create trigger first_touch_identifier_site_marks_fill_only
  before update of site_visitor_id, whatsapp_ref on inquiry.first_touch_identifier
  for each row execute function inquiry.site_marks_fill_only();

-- The label is written with the lead (insert). Afterwards it may only be emptied: the erasure of the earlier lead it names
-- empties `same_visitor_lead_id` wherever it points there (inquiry/commands.ts), for every role.
create or replace function inquiry.returning_empty_only() returns trigger
  language plpgsql
  set search_path = pg_catalog
  as $$
begin
  if (new.returning_kind is not null and new.returning_kind is distinct from old.returning_kind)
     or (new.same_visitor_lead_id is not null and new.same_visitor_lead_id is distinct from old.same_visitor_lead_id) then
    raise exception 'a lead''s new or returning label may only be emptied' using errcode = 'check_violation';
  end if;
  return new;
end
$$;
revoke all on function inquiry.returning_empty_only() from public;
drop trigger if exists first_touch_identifier_returning_empty_only on inquiry.first_touch_identifier;
create trigger first_touch_identifier_returning_empty_only
  before update of returning_kind, same_visitor_lead_id on inquiry.first_touch_identifier
  for each row execute function inquiry.returning_empty_only();

-- the two marks may be filled later (a chat linked to the lead); the label only emptied (above)
grant update (site_visitor_id, whatsapp_ref) on conversation.conversation_identifier to crm_app;
grant update (site_visitor_id, whatsapp_ref, returning_kind, same_visitor_lead_id) on inquiry.first_touch_identifier to crm_app;
grant update (visitor_id) on conversation.conversation_visit to crm_app;

-- ---- "seen before": the indexes of the New / Returning label (their guard is at the top) -----------------------------------
create index if not exists first_touch_identifier_site_visitor
  on inquiry.first_touch_identifier (tenant_id, site_visitor_id) where site_visitor_id is not null;
-- the erasure of a lead empties the label of the leads that name it
create index if not exists first_touch_identifier_same_visitor
  on inquiry.first_touch_identifier (tenant_id, same_visitor_lead_id) where same_visitor_lead_id is not null;
create index if not exists conversation_identifier_site_visitor
  on conversation.conversation_identifier (tenant_id, site_visitor_id) where site_visitor_id is not null;
create index if not exists conversation_visit_visitor
  on conversation.conversation_visit (tenant_id, visitor_id) where visitor_id is not null;
-- after the identifier tables' new columns, as the app takes its locks (the identifier row, then the touches)
create index if not exists touch_visitor on inquiry.touch (tenant_id, visitor_id) where visitor_id is not null;

-- ---- inbound.website: the WhatsApp settings ----------------------------------------------------------------------------
alter table inbound.website
  add column if not exists whatsapp_mode text not null default 'marked',
  add column if not exists whatsapp_numbers text[] not null default '{}',
  add column if not exists site_id_source text,
  add column if not exists site_id_name text,
  add column if not exists site_id_pattern text,
  add column if not exists last_whatsapp_click_at timestamptz,
  add column if not exists last_whatsapp_match_at timestamptz,
  -- review L6: the last click refused because the id did not match the pattern (the page warns); a time only, never the id
  add column if not exists last_whatsapp_refused_at timestamptz;

do $m15_s7_website$
begin
  if not exists (select 1 from pg_constraint where conname = 'website_whatsapp_check'
                  and conrelid = 'inbound.website'::regclass) then
    alter table inbound.website add constraint website_whatsapp_check check (
      whatsapp_mode in ('marked', 'auto', 'site_id')
      and cardinality(whatsapp_numbers) <= 10
      and array_position(whatsapp_numbers, null) is null
      and array_to_string(whatsapp_numbers, ',') ~ '^([1-9][0-9]{6,14}(,[1-9][0-9]{6,14})*)?$'
      and (site_id_source is null or site_id_source in ('local_storage', 'session_storage', 'cookie', 'global'))
      and (site_id_name is null or (char_length(site_id_name) between 1 and 100 and site_id_name !~ '[\x01-\x1f\x7f-\x9f]'))
      and (site_id_pattern is null
           or (char_length(site_id_pattern) between 1 and 200 and site_id_pattern !~ '[\x01-\x20\x7f-\x9f]'))
      -- the three come together, and `site_id` needs them
      and ((site_id_source is null) = (site_id_name is null) and (site_id_name is null) = (site_id_pattern is null))
      and (whatsapp_mode <> 'site_id' or site_id_source is not null)
    ) not valid;
  end if;
end
$m15_s7_website$;
alter table inbound.website validate constraint website_whatsapp_check;

grant update (whatsapp_mode, whatsapp_numbers, site_id_source, site_id_name, site_id_pattern,
              last_whatsapp_click_at, last_whatsapp_match_at, last_whatsapp_refused_at) on inbound.website to crm_app;


-- ============================================================================================================================
-- Schema 108 (SUPPORTED_SCHEMA { min: 107, latest: 108 }): the build names a new column only after
-- `platform.schema_version() >= 108` (websiteWhatsappReady); below that a website reads as `marked`. The new table and the
-- identifier columns are used only for a website in `auto` or `site_id` mode, which a 107 database cannot hold.
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 108';

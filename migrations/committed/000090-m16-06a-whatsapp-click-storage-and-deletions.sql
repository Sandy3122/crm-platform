--! Previous: sha1:ff8cf0b48d71ba567b573cf75b95e50b2e66860e
--! Hash: sha1:33bb0cb8a2bfca35d3fb483d3c04531119958617
--! Message: M16-06a WhatsApp click storage and deletions

-- Write the migration here. Expand/contract only (PADR-025).

-- M16-06 part 06a (PADR-018, 029, 052, 101): the storage and the deletions for the WhatsApp click.
--  * inbound.whatsapp_tap: a tap on a business's marked WhatsApp link: the SHA-256 of the code the browser put in the message
--    (never the code itself), the website and the visit, kept at most 7 days. Taken (deleted) by the message that carries the
--    code (06b); an unused one is deleted by the kind inbound.purge_whatsapp_taps. crm_app may select, insert and delete,
--    never update; no router right (the public route of 06b works under the website's tenant). Not exported (not-exported.ts).
--  * conversation.conversation_visit: the visit joined to a staff thread. Its click ids are kept apart from the visit, always
--    with a click time (a check), so the 90-day deletion (conversation.purge_click_ids) finds them by a partial index.
--  * conversation.conversation_identifier: a click time of its own, the ad id and the ad type. crm_app may fill an empty place
--    and empty a value; one value is never changed into another (a trigger, for every role).
--  * inquiry.first_touch_identifier: the WhatsApp click gets a click time of its own (wa_clicked_at), and the ad id and ad
--    type. The rule of 000083 is replaced: an empty place may be filled (a newly filled click id needs its time), a value may
--    be emptied, no value is ever changed into another (for every role). The Meta lead id, the raw value and
--    the seed stay without an update right.
--  * conversation.conversation_visit gets a trigger too: the click time changes only together with the click ids, both may be
--    emptied, a new set of click ids comes with a new time of its own, and the joined time never goes back.
--  * inbound.whatsapp_conversation: first_touch_at, the time the first message was SENT (written with the referral), from which
--    its click id ages (older rows: created_at). crm_app may update first_touch_referral and first_touch_at, and a trigger lets
--    an update only take the key ctwa_clid out (the 90-day deletion) or empty both (an erasure). It fires only when an update
--    names one of them: the upsert of every message never does.
-- A click time is filled only in the same update that fills its click id, so an id that is already there is never re-timed.
-- Expand only and re-runnable. Code of schema 89 keeps working: it never reads the new tables or columns, its inserts leave the
-- new columns empty, and its deletion empties ctwa_clid together with clicked_at, which the new rule allows. (On a Lead whose
-- WhatsApp click has its own time, an old worker may so empty the WhatsApp click id early during the release: a marketing value
-- for one short period, never a lead.)
-- Locks: ADD COLUMN without a default and ADD CONSTRAINT ... NOT VALID change the catalogue only (a brief ACCESS EXCLUSIVE,
-- bounded by lock_timeout). VALIDATE then reads the table once while that lock is still held, and CREATE INDEX holds a SHARE
-- lock while it builds. conversation_identifier and first_touch_identifier hold one row per ad thread or Lead and nothing is
-- deployed: they are small (the rule in 000043 and 000083). inbound.whatsapp_conversation takes every message; its new index
-- is partial and holds only the senders that came from an ad, but the build reads the whole table under a SHARE lock (messages
-- wait). Nothing is deployed yet, so it is built here; a guard stops the migration when the table is over 256 MB. Its column is
-- added before its trigger and index, so the ACCESS EXCLUSIVE lock comes first and is never upgraded (the order of 000045).
-- Give up loudly rather than queue.
set local lock_timeout = '5s';

do $m16_06a$
begin
  if to_regclass('inbound.whatsapp_tap') is not null then
    return;
  end if;

  create table inbound.whatsapp_tap (
    tenant_id   uuid not null default platform.current_tenant_id() references platform.tenant (id),
    -- SHA-256 of the normalised code; the code itself is never stored
    code_hash   bytea not null check (octet_length(code_hash) = 32),
    website_id  uuid not null,
    -- the cleaned visit (only the names the business keeps): 8 KiB as JSON in the code, 16 KiB at most here
    visit       jsonb not null check (jsonb_typeof(visit) = 'object' and pg_column_size(visit) <= 16384),
    created_at  timestamptz not null default now(),
    expires_at  timestamptz not null,
    primary key (tenant_id, code_hash),
    constraint whatsapp_tap_expiry check (expires_at > created_at and expires_at <= created_at + interval '7 days'),
    -- crm_app never deletes a website (no grant), and offboarding deletes children first (offboarding.ts, deletionOrder);
    -- a website removed in any other way takes its unused taps with it
    foreign key (tenant_id, website_id) references inbound.website (tenant_id, id) on delete cascade
  );
  call platform.protect_tenant_table('inbound.whatsapp_tap');
  -- the deletion of unused taps
  create index whatsapp_tap_expires on inbound.whatsapp_tap (tenant_id, expires_at);
  -- the foreign key, and the count of a website's unused taps (06b)
  create index whatsapp_tap_website on inbound.whatsapp_tap (tenant_id, website_id, created_at);

  create table conversation.conversation_visit (
    tenant_id        uuid not null default platform.current_tenant_id() references platform.tenant (id),
    conversation_id  uuid not null,
    -- the joined visit without its click ids (they are in click_ids and are deleted 90 days after the click)
    visit            jsonb not null check (jsonb_typeof(visit) = 'object' and pg_column_size(visit) <= 16384
                                           and not (visit ?| array['click_ids', 'clickIds', 'clicked_at', 'clickedAt'])),
    click_ids        jsonb check (jsonb_typeof(click_ids) = 'object' and pg_column_size(click_ids) <= 16384),
    clicked_at       timestamptz,
    joined_at        timestamptz not null,
    -- the foreign key is the primary key: a thread has at most one joined visit, and no further index is needed
    primary key (tenant_id, conversation_id),
    foreign key (tenant_id, conversation_id) references conversation.conversation (tenant_id, id),
    constraint conversation_visit_click_time check (click_ids is null or clicked_at is not null)
  );
  call platform.protect_tenant_table('conversation.conversation_visit');
  -- the 90-day deletion: only visits that still hold a click id
  create index conversation_visit_click_due on conversation.conversation_visit (tenant_id, clicked_at)
    where click_ids is not null;
end
$m16_06a$;

revoke all on inbound.whatsapp_tap, conversation.conversation_visit from crm_app;
grant select, insert, delete on inbound.whatsapp_tap to crm_app;
grant select, insert, delete on conversation.conversation_visit to crm_app;
grant update (visit, click_ids, clicked_at, joined_at) on conversation.conversation_visit to crm_app;

-- conversation.conversation_identifier: the click time, the ad id and the ad type
alter table conversation.conversation_identifier
  add column if not exists clicked_at timestamptz,
  add column if not exists wa_ad_id text,
  add column if not exists wa_ad_type text;

-- inquiry.first_touch_identifier: the WhatsApp click time, the ad id and the ad type
alter table inquiry.first_touch_identifier
  add column if not exists wa_clicked_at timestamptz,
  add column if not exists wa_ad_id text,
  add column if not exists wa_ad_type text;

do $m16_06a_checks$
begin
  -- the code pattern of inquiry.first_touch (000023)
  if not exists (select 1 from pg_constraint where conname = 'conversation_identifier_wa_ad_check'
                  and conrelid = 'conversation.conversation_identifier'::regclass) then
    alter table conversation.conversation_identifier add constraint conversation_identifier_wa_ad_check check (
      (wa_ad_id is null or (char_length(wa_ad_id) <= 100 and wa_ad_id ~ '^[A-Za-z0-9_.:-]+$'))
      and (wa_ad_type is null or (char_length(wa_ad_type) <= 100 and wa_ad_type ~ '^[A-Za-z0-9_.:-]+$'))
    ) not valid;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'first_touch_identifier_wa_ad_check'
                  and conrelid = 'inquiry.first_touch_identifier'::regclass) then
    alter table inquiry.first_touch_identifier add constraint first_touch_identifier_wa_ad_check check (
      (wa_ad_id is null or (char_length(wa_ad_id) <= 100 and wa_ad_id ~ '^[A-Za-z0-9_.:-]+$'))
      and (wa_ad_type is null or (char_length(wa_ad_type) <= 100 and wa_ad_type ~ '^[A-Za-z0-9_.:-]+$'))
    ) not valid;
  end if;
end
$m16_06a_checks$;
alter table conversation.conversation_identifier validate constraint conversation_identifier_wa_ad_check;
alter table inquiry.first_touch_identifier validate constraint first_touch_identifier_wa_ad_check;

-- A thread's ad data: an empty place may be filled and a value emptied (the 90-day deletion empties the click id and its
-- time), one value is never changed into another, and a newly filled click id comes with its time; the time is filled only
-- together with its id, never for an id already there. For every role. The Meta
-- lead id and the raw value never change. A restore and a move INSERT their rows, which this trigger does not see; an erasure deletes the row.
create or replace function conversation.identifier_fill_only() returns trigger
  language plpgsql
  set search_path = pg_catalog
  as $$
begin
  if (old.ctwa_clid is not null and new.ctwa_clid is not null and new.ctwa_clid is distinct from old.ctwa_clid)
     or (old.clicked_at is not null and new.clicked_at is not null and new.clicked_at is distinct from old.clicked_at)
     or (old.wa_source_url is not null and new.wa_source_url is not null and new.wa_source_url is distinct from old.wa_source_url)
     or (old.wa_headline is not null and new.wa_headline is not null and new.wa_headline is distinct from old.wa_headline)
     or (old.wa_ad_id is not null and new.wa_ad_id is not null and new.wa_ad_id is distinct from old.wa_ad_id)
     or (old.wa_ad_type is not null and new.wa_ad_type is not null and new.wa_ad_type is distinct from old.wa_ad_type)
     or new.meta_lead_id is distinct from old.meta_lead_id
     or new.raw_source_value is distinct from old.raw_source_value then
    raise exception 'an ad value of a thread may only be filled or emptied' using errcode = 'check_violation';
  end if;
  if (old.ctwa_clid is null and new.ctwa_clid is not null and new.clicked_at is null)
     or (old.clicked_at is null and new.clicked_at is not null
         and not (old.ctwa_clid is null and new.ctwa_clid is not null)) then
    raise exception 'a click id and its click time are filled together' using errcode = 'check_violation';
  end if;
  -- the time is never emptied while its id stays
  if old.clicked_at is not null and new.clicked_at is null and new.ctwa_clid is not null then
    raise exception 'a click time is emptied only with its click id' using errcode = 'check_violation';
  end if;
  return new;
end
$$;
revoke all on function conversation.identifier_fill_only() from public;
drop trigger if exists conversation_identifier_fill_only on conversation.conversation_identifier;
create trigger conversation_identifier_fill_only
  before update on conversation.conversation_identifier
  for each row execute function conversation.identifier_fill_only();
grant update (ctwa_clid, clicked_at, wa_source_url, wa_headline, wa_ad_id, wa_ad_type)
  on conversation.conversation_identifier to crm_app;

-- The same rule on a Lead. It replaces the rule of 000083 ("may only be emptied"); the function keeps its name, so the trigger
-- stays as it is. Empty to a value: allowed (filled from a linked thread, 06b); a newly filled click id needs its time
-- (wa_clicked_at for the WhatsApp one, clicked_at for the others), and a time is filled only together with its ids, never for
-- ids already there (an older Lead's WhatsApp click id counts from clicked_at). A value to empty: allowed (the 90-day deletion empties the
-- click ids and their times). One value to another: refused, for every column below and every role.
create or replace function inquiry.click_ids_only_emptied() returns trigger
  language plpgsql
  set search_path = pg_catalog
  as $$
begin
  if (old.ctwa_clid is not null and new.ctwa_clid is not null and new.ctwa_clid is distinct from old.ctwa_clid)
     or (old.gclid is not null and new.gclid is not null and new.gclid is distinct from old.gclid)
     or (old.gbraid is not null and new.gbraid is not null and new.gbraid is distinct from old.gbraid)
     or (old.wbraid is not null and new.wbraid is not null and new.wbraid is distinct from old.wbraid)
     or (old.fbclid is not null and new.fbclid is not null and new.fbclid is distinct from old.fbclid)
     or (old.fbc is not null and new.fbc is not null and new.fbc is distinct from old.fbc)
     or (old.fbp is not null and new.fbp is not null and new.fbp is distinct from old.fbp)
     or (old.clicked_at is not null and new.clicked_at is not null and new.clicked_at is distinct from old.clicked_at)
     or (old.wa_clicked_at is not null and new.wa_clicked_at is not null
         and new.wa_clicked_at is distinct from old.wa_clicked_at)
     -- the ad's own values
     or (old.wa_source_url is not null and new.wa_source_url is not null and new.wa_source_url is distinct from old.wa_source_url)
     or (old.wa_headline is not null and new.wa_headline is not null and new.wa_headline is distinct from old.wa_headline)
     or (old.wa_ad_id is not null and new.wa_ad_id is not null and new.wa_ad_id is distinct from old.wa_ad_id)
     or (old.wa_ad_type is not null and new.wa_ad_type is not null and new.wa_ad_type is distinct from old.wa_ad_type) then
    raise exception 'a click id may only be filled or emptied' using errcode = 'check_violation';
  end if;
  if (old.ctwa_clid is null and new.ctwa_clid is not null and new.wa_clicked_at is null)
     or (new.clicked_at is null and ((old.gclid is null and new.gclid is not null)
         or (old.gbraid is null and new.gbraid is not null) or (old.wbraid is null and new.wbraid is not null)
         or (old.fbclid is null and new.fbclid is not null) or (old.fbc is null and new.fbc is not null)
         or (old.fbp is null and new.fbp is not null))) then
    raise exception 'a click id needs its click time' using errcode = 'check_violation';
  end if;
  -- the WhatsApp time only with a WhatsApp id filled now; the website time only with website ids filled now, none there before,
  -- and not over an older WhatsApp id that counts from clicked_at
  if (old.wa_clicked_at is null and new.wa_clicked_at is not null
      and not (old.ctwa_clid is null and new.ctwa_clid is not null))
     or (old.clicked_at is null and new.clicked_at is not null
         and not (old.gclid is null and old.gbraid is null and old.wbraid is null and old.fbclid is null
                  and old.fbc is null and old.fbp is null
                  and (new.gclid is not null or new.gbraid is not null or new.wbraid is not null
                       or new.fbclid is not null or new.fbc is not null or new.fbp is not null)
                  and not (old.ctwa_clid is not null and old.wa_clicked_at is null))) then
    raise exception 'a click time is filled only together with its click id' using errcode = 'check_violation';
  end if;
  -- a time is never emptied while its ids stay (an older Lead's WhatsApp click id counts from clicked_at)
  if (old.wa_clicked_at is not null and new.wa_clicked_at is null and new.ctwa_clid is not null)
     or (old.clicked_at is not null and new.clicked_at is null
         and (new.gclid is not null or new.gbraid is not null or new.wbraid is not null or new.fbclid is not null
              or new.fbc is not null or new.fbp is not null
              or (new.ctwa_clid is not null and new.wa_clicked_at is null))) then
    raise exception 'a click time is emptied only with its click ids' using errcode = 'check_violation';
  end if;
  return new;
end
$$;
revoke all on function inquiry.click_ids_only_emptied() from public;
grant update (wa_clicked_at, wa_source_url, wa_headline, wa_ad_id, wa_ad_type) on inquiry.first_touch_identifier to crm_app;

-- A visit's click ids and their time: the time changes only with the ids; ids and time may be emptied together; a new set of
-- ids comes with a new time of its own (never another time for the same ids); the joined time never goes back. For every role.
create or replace function conversation.visit_click_ids_with_time() returns trigger
  language plpgsql
  set search_path = pg_catalog
  as $$
begin
  if (new.click_ids is not distinct from old.click_ids and new.clicked_at is distinct from old.clicked_at)
     or (new.click_ids is null and old.click_ids is not null and new.clicked_at is not null)
     or (new.click_ids is not null and new.click_ids is distinct from old.click_ids
         and new.clicked_at is not distinct from old.clicked_at)
     or new.joined_at < old.joined_at then
    raise exception 'a click time changes only with its click ids, and a visit is never joined earlier'
      using errcode = 'check_violation';
  end if;
  return new;
end
$$;
revoke all on function conversation.visit_click_ids_with_time() from public;
drop trigger if exists conversation_visit_click_ids_with_time on conversation.conversation_visit;
create trigger conversation_visit_click_ids_with_time
  before update of click_ids, clicked_at, joined_at on conversation.conversation_visit
  for each row execute function conversation.visit_click_ids_with_time();

-- inbound.whatsapp_conversation: when the first message (the one with the referral) was sent; added first (see Locks above)
alter table inbound.whatsapp_conversation add column if not exists first_touch_at timestamptz;

-- The referral of a WhatsApp sender's first message: an update may only take out its key ctwa_clid (the 90-day deletion), or
-- empty the referral together with its time (an erasure). The time never changes otherwise.
create or replace function inbound.referral_click_id_only_removed() returns trigger
  language plpgsql
  set search_path = pg_catalog
  as $$
begin
  if new.first_touch_referral is null and new.first_touch_at is null then
    return new;
  end if;
  if new.first_touch_at is distinct from old.first_touch_at
     or (new.first_touch_referral is distinct from old.first_touch_referral
         and not (jsonb_typeof(old.first_touch_referral) = 'object' and old.first_touch_referral ? 'ctwa_clid'
                  and new.first_touch_referral is not distinct from (old.first_touch_referral - 'ctwa_clid'))) then
    raise exception 'a first referral may only lose its click id or be emptied' using errcode = 'check_violation';
  end if;
  return new;
end
$$;
revoke all on function inbound.referral_click_id_only_removed() from public;
drop trigger if exists whatsapp_conversation_referral_click_id_only on inbound.whatsapp_conversation;
create trigger whatsapp_conversation_referral_click_id_only
  before update of first_touch_referral, first_touch_at on inbound.whatsapp_conversation
  for each row execute function inbound.referral_click_id_only_removed();
grant update (first_touch_referral, first_touch_at) on inbound.whatsapp_conversation to crm_app;

-- the 90-day deletion of a thread's WhatsApp click id: by its click time, and the rows without one (older rows and older
-- exports, judged by the thread's created_at)
create index if not exists conversation_identifier_click_due
  on conversation.conversation_identifier (tenant_id, clicked_at)
  where ctwa_clid is not null or clicked_at is not null;
create index if not exists conversation_identifier_click_untimed
  on conversation.conversation_identifier (tenant_id, conversation_id)
  where clicked_at is null and ctwa_clid is not null;
-- ... of a Lead's WhatsApp click id by its own time
create index if not exists first_touch_identifier_wa_click_due
  on inquiry.first_touch_identifier (tenant_id, wa_clicked_at)
  where ctwa_clid is not null or wa_clicked_at is not null;
-- ... and of the click id in a sender's first referral, 90 days after the first message was sent (older rows: when the row was
-- made), in two partial indexes on plain columns (an expression index is not searched under row level security). Built here,
-- under a SHARE lock while each reads the table: refused on a table over 256 MB, where they must be built concurrently instead.
-- Earlier drafts of this file built them under other names (development databases only).
do $m16_06a_size$
begin
  if pg_relation_size('inbound.whatsapp_conversation') > 256 * 1024 * 1024
     and (to_regclass('inbound.whatsapp_conversation_referral_click_sent') is null
          or to_regclass('inbound.whatsapp_conversation_referral_click_untimed') is null) then
    raise exception 'm16-06a: inbound.whatsapp_conversation is over 256 MB: build its indexes concurrently in a file of their own';
  end if;
end
$m16_06a_size$;
drop index if exists inbound.whatsapp_conversation_referral_click_id;
drop index if exists inbound.whatsapp_conversation_referral_click_due;
create index if not exists whatsapp_conversation_referral_click_sent
  on inbound.whatsapp_conversation (tenant_id, first_touch_at)
  where first_touch_referral ? 'ctwa_clid' and first_touch_at is not null;
create index if not exists whatsapp_conversation_referral_click_untimed
  on inbound.whatsapp_conversation (tenant_id, created_at)
  where first_touch_referral ? 'ctwa_clid' and first_touch_at is null;

-- SUPPORTED_SCHEMA {min: 90, latest: 90}: the 90-day deletions and the export read the new tables and columns (42P01 and 42703
-- on 89), and a new thread with a WhatsApp click id writes its clicked_at.
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 90';

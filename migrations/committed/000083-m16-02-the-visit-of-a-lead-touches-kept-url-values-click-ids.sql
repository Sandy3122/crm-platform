--! Previous: sha1:0e89e66399415b3a494e5b5d5195490c1878c860
--! Hash: sha1:71adb2dbf703a3580b948902e8cd80958b2bbb77
--! Message: M16-02 the visit of a lead: touches, kept URL values, click ids with a 90-day end, result seed

-- Write the migration here. Expand/contract only (PADR-025).

-- M16-02 (PADR-018, 029, 052, 101): the visit of a Lead is stored with it.
--  * inquiry.touch: the first and the latest touch of the visit that made the Lead: the visitor id of the business's website,
--    the landing page and the referring site WITHOUT their query and fragment (the database refuses `?` and `#`), and when.
--    Insert only: written once, when the Lead is created; erased with the person (crm_app may delete, never update).
--  * inquiry.touch_value: the name and value of each URL value kept with a touch (insert only, erased with the person).
--  * inquiry.first_touch_identifier: six more click ids (gclid, gbraid, wbraid, fbclid, fbc, fbp), the click time and the
--    Lead's random result seed (M16-11b). crm_app may EMPTY a click id or the click time, nothing more: the column grant
--    names only those eight columns, and the trigger below refuses any new value but null (for every role). Filling an
--    empty place comes with M16-06, in a migration of its own. The Meta lead id and the seed are never updated.
--  * The 90-day deletion of click ids (kind inquiry.purge_click_ids) finds its rows through two partial indexes: by the click
--    time, and the rows without one. Only rows that still hold a click id are in them, so a Lead with only a seed costs the
--    indexes nothing.
--  * The checks are the same rules the code applies before it writes (src/modules/inquiry/visit.ts), so a visit the code
--    accepts is never refused here: a refusal would stop the Lead.
-- Expand only and re-runnable. Schema 82 code keeps working: it never reads the new tables or columns, its inserts leave
-- the new columns empty, and it never updates first_touch_identifier.
-- Locks: ADD COLUMN without a default and ADD CONSTRAINT ... NOT VALID change the catalogue only (a brief ACCESS EXCLUSIVE,
-- bounded by lock_timeout). VALIDATE reads the table once; inside this migration's transaction the lock taken above is still
-- held while it does, so the table waits that long. The table holds one row per ad lead today and nothing is deployed: it is
-- small, and the index is built non-concurrently (the rule in 000043). The new foreign keys lock inquiry.inquiry until the
-- commit: give up loudly rather than queue.
set local lock_timeout = '5s';

do $m16_02$
begin
  if to_regclass('inquiry.touch') is not null then
    return;
  end if;

  create table inquiry.touch (
    tenant_id    uuid not null default platform.current_tenant_id() references platform.tenant (id),
    inquiry_id   uuid not null,
    kind         text not null check (kind in ('first', 'latest')),
    -- the website's own random id for this visitor
    visitor_id   text check (visitor_id ~ '^[A-Za-z0-9_-]{1,64}$'),
    page         text check (char_length(page) <= 500 and page ~ '^https?://' and page !~ '[?#]'),
    referrer     text check (char_length(referrer) <= 500 and referrer ~ '^https?://' and referrer !~ '[?#]'),
    touched_at   timestamptz not null,
    captured_at  timestamptz not null,
    primary key (tenant_id, inquiry_id, kind),
    foreign key (tenant_id, inquiry_id) references inquiry.inquiry (tenant_id, id)
  );
  call platform.protect_tenant_table('inquiry.touch');

  create table inquiry.touch_value (
    tenant_id   uuid not null default platform.current_tenant_id() references platform.tenant (id),
    inquiry_id  uuid not null,
    kind        text not null check (kind in ('first', 'latest')),
    -- lower case; never a click id (those have their own columns and are deleted after 90 days)
    name        text not null check (name ~ '^[a-z][a-z0-9_]{0,63}$'
                                     and name not in ('gclid', 'gbraid', 'wbraid', 'fbclid', 'fbc', 'fbp', 'ctwa_clid')),
    value       text not null check (char_length(value) between 1 and 500 and value !~ '[\x01-\x1f\x7f-\x9f]'),
    primary key (tenant_id, inquiry_id, kind, name),
    foreign key (tenant_id, inquiry_id, kind) references inquiry.touch (tenant_id, inquiry_id, kind)
  );
  call platform.protect_tenant_table('inquiry.touch_value');
  -- each foreign key is the first part of its table's primary key: a delete or a key change on the row it names never
  -- scans the table, and no further index is needed
end
$m16_02$;

revoke all on inquiry.touch, inquiry.touch_value from crm_app;
grant select, insert, delete on inquiry.touch, inquiry.touch_value to crm_app;

alter table inquiry.first_touch_identifier
  add column if not exists gclid text,
  add column if not exists gbraid text,
  add column if not exists wbraid text,
  add column if not exists fbclid text,
  add column if not exists fbc text,
  add column if not exists fbp text,
  add column if not exists clicked_at timestamptz,
  add column if not exists result_seed text;

do $m16_02_checks$
begin
  if not exists (select 1 from pg_constraint where conname = 'first_touch_identifier_click_ids_check'
                  and conrelid = 'inquiry.first_touch_identifier'::regclass) then
    -- stored exactly as they came (case kept, nothing decoded): only the length and no control character
    alter table inquiry.first_touch_identifier add constraint first_touch_identifier_click_ids_check check (
      (gclid is null or (char_length(gclid) between 1 and 500 and gclid !~ '[\x01-\x1f\x7f-\x9f]'))
      and (gbraid is null or (char_length(gbraid) between 1 and 500 and gbraid !~ '[\x01-\x1f\x7f-\x9f]'))
      and (wbraid is null or (char_length(wbraid) between 1 and 500 and wbraid !~ '[\x01-\x1f\x7f-\x9f]'))
      and (fbclid is null or (char_length(fbclid) between 1 and 500 and fbclid !~ '[\x01-\x1f\x7f-\x9f]'))
      and (fbc is null or (char_length(fbc) between 1 and 500 and fbc !~ '[\x01-\x1f\x7f-\x9f]'))
      and (fbp is null or (char_length(fbp) between 1 and 500 and fbp !~ '[\x01-\x1f\x7f-\x9f]'))
    ) not valid;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'first_touch_identifier_result_seed_check'
                  and conrelid = 'inquiry.first_touch_identifier'::regclass) then
    -- 32 random bytes as lower-case hex
    alter table inquiry.first_touch_identifier add constraint first_touch_identifier_result_seed_check
      check (result_seed ~ '^[0-9a-f]{64}$') not valid;
  end if;
end
$m16_02_checks$;
alter table inquiry.first_touch_identifier validate constraint first_touch_identifier_click_ids_check;
alter table inquiry.first_touch_identifier validate constraint first_touch_identifier_result_seed_check;

-- A click id or the click time may only be emptied. For every role: the deletion after 90 days empties them, and no update
-- writes one. A restore and a move INSERT their rows, which this trigger does not see.
create or replace function inquiry.click_ids_only_emptied() returns trigger
  language plpgsql
  set search_path = pg_catalog
  as $$
begin
  if (new.ctwa_clid is not null and new.ctwa_clid is distinct from old.ctwa_clid)
     or (new.gclid is not null and new.gclid is distinct from old.gclid)
     or (new.gbraid is not null and new.gbraid is distinct from old.gbraid)
     or (new.wbraid is not null and new.wbraid is distinct from old.wbraid)
     or (new.fbclid is not null and new.fbclid is distinct from old.fbclid)
     or (new.fbc is not null and new.fbc is distinct from old.fbc)
     or (new.fbp is not null and new.fbp is distinct from old.fbp)
     or (new.clicked_at is not null and new.clicked_at is distinct from old.clicked_at) then
    raise exception 'a click id may only be emptied' using errcode = 'check_violation';
  end if;
  return new;
end
$$;
revoke all on function inquiry.click_ids_only_emptied() from public;
drop trigger if exists first_touch_identifier_click_ids_only_emptied on inquiry.first_touch_identifier;
create trigger first_touch_identifier_click_ids_only_emptied
  before update on inquiry.first_touch_identifier
  for each row execute function inquiry.click_ids_only_emptied();

-- the right to empty: these eight columns; never the Meta lead id, the raw values or the seed
grant update (ctwa_clid, gclid, gbraid, wbraid, fbclid, fbc, fbp, clicked_at) on inquiry.first_touch_identifier to crm_app;

-- the 90-day deletion: only rows that still hold something to delete
create index if not exists first_touch_identifier_click_due
  on inquiry.first_touch_identifier (tenant_id, clicked_at)
  where ctwa_clid is not null or gclid is not null or gbraid is not null or wbraid is not null or fbclid is not null
     or fbc is not null or fbp is not null or clicked_at is not null;

-- ... and rows that hold a click id without a click time (written before M16-02, or loaded from an older export): judged by the
-- first touch. Every Lead stored with a click id from now on has a click time, so this one stays small.
create index if not exists first_touch_identifier_click_untimed
  on inquiry.first_touch_identifier (tenant_id, inquiry_id)
  where clicked_at is null and (ctwa_clid is not null or gclid is not null or gbraid is not null or wbraid is not null
     or fbclid is not null or fbc is not null or fbp is not null);

-- SUPPORTED_SCHEMA {min: 83, latest: 83}: every new Lead writes first_touch_identifier.result_seed, and a Lead with a visit
-- writes inquiry.touch, which schema 82 does not have (42703 and 42P01 on 82).
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 83';

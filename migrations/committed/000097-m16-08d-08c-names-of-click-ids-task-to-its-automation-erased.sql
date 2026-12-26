--! Previous: sha1:e8db80fcc1ec6172c5e5208aef842353cc0e6549
--! Hash: sha1:f5ee8b88076cbb59735e1a5f37a94cac2c4a2c0e
--! Message: M16-08d/08c names of click ids, task to its automation, erased visit types, Google sign-in

-- Write the migration here. Expand/contract only (PADR-025).
--
-- M16-08d B6 (outline .local/m16-plans/m16-08d-b6-outline.md, approved 2026-12-26). Expand only, re-runnable. Four parts (A and B for B6, C for M12-06b-F1, D for M16-14a).
--
-- Locks: ADD COLUMN without a default and SET DEFAULT change the catalogue only (ACCESS EXCLUSIVE, the wait for it bounded by
-- lock_timeout); no table rewrite, no index. The one VALIDATE reads first_touch_identifier once under that lock (as 000083,
-- 000090); the constraint holds for every row there (null or '{}'). Nothing is deployed and the tables are small. Give up loudly
-- rather than queue behind a long transaction.
-- No backfill: a migration sees no tenant rows (FORCE row level security, no tenant; the rule of 000084).
set local lock_timeout = '5s';

-- ============================================================================================================================
-- Part A (B6-0): the click mark of a Lead.
--
--  * inquiry.first_touch_identifier.had_click_ids: the names of the click ids the Lead ever held (ours, the cookies, WhatsApp's,
--    other platforms' in inquiry.touch_click_id), sorted, no repeats. Names only (codes such as `gclid`), never an id. The 90-day
--    deletion empties the ids and their times and deletes touch_click_id rows; the names stay. So a condition "is there a
--    <name>" answers "empty" only when the Lead never held that name, whatever its age (held and gone now: the id was deleted,
--    the condition is blocked). Per name, so a Lead with a gclid can still read "no fbclid". It lives on this row because the
--    row stays when its ids are emptied, and an erasure DELETES the row (commands.ts, erasure of a Lead): the mark goes with
--    the person.
--  * null: a row from before this migration, or loaded from an export older than format 17. It stays null for good, and the
--    age rule of 08b part 2 is used for it (unchanged). New rows: '{}', filled by the triggers.
--  * Triggers set it, so every writer is covered (website script, incoming webhook, form, WhatsApp, the fill from a linked chat,
--    ad click fills, import, restore, move): on insert of the row (its click ids, and the touch_click_id rows of its Lead that a
--    restore may load first), on update (a click id filled in), and on insert of a touch_click_id row. A name is never removed:
--    an update can only add names.
--  * crm_app may update the column (only to add a name, through the trigger of touch_click_id; the row trigger keeps every
--    removal out). The functions are SECURITY INVOKER with a fixed search_path; row level security applies as for the caller.
-- Two statements on purpose: ADD COLUMN with a default would give every EXISTING row '{}' ("never held one") instead of null
-- (no mark: the age rule). The column comes without a default, so the rows already there stay null; then the default is set,
-- which only new rows get.
alter table inquiry.first_touch_identifier add column if not exists had_click_ids text[];
alter table inquiry.first_touch_identifier alter column had_click_ids set default '{}';

do $m16_b6a$
begin
  if not exists (select 1 from pg_constraint where conname = 'first_touch_identifier_had_click_ids_size'
                  and conrelid = 'inquiry.first_touch_identifier'::regclass) then
    alter table inquiry.first_touch_identifier add constraint first_touch_identifier_had_click_ids_size
      check (had_click_ids is null or cardinality(had_click_ids) <= 32) not valid;
  end if;
end
$m16_b6a$;
alter table inquiry.first_touch_identifier validate constraint first_touch_identifier_had_click_ids_size;

create or replace function inquiry.had_click_mark() returns trigger
  language plpgsql
  set search_path = pg_catalog
  as $$
declare
  held text[] := array_remove(array[
    case when new.gclid is not null then 'gclid' end,
    case when new.gbraid is not null then 'gbraid' end,
    case when new.wbraid is not null then 'wbraid' end,
    case when new.fbclid is not null then 'fbclid' end,
    case when new.fbc is not null then 'fbc' end,
    case when new.fbp is not null then 'fbp' end,
    case when new.ctwa_clid is not null then 'ctwa_clid' end], null);
  names text[];
begin
  if tg_op = 'INSERT' then
    -- an older export's row: no mark, for good
    if new.had_click_ids is null then
      return new;
    end if;
    select coalesce(array_agg(t.name), '{}') into names
      from inquiry.touch_click_id t
     where t.tenant_id = new.tenant_id and t.inquiry_id = new.inquiry_id;
    names := names || held || new.had_click_ids;
  else
    -- a row from before 000097 keeps no mark; otherwise names are only ever added
    if old.had_click_ids is null then
      new.had_click_ids := null;
      return new;
    end if;
    names := old.had_click_ids || held || coalesce(new.had_click_ids, '{}');
  end if;
  new.had_click_ids := (select coalesce(array_agg(distinct x order by x), '{}') from unnest(names) x);
  return new;
end
$$;
revoke all on function inquiry.had_click_mark() from public;
drop trigger if exists first_touch_identifier_had_click on inquiry.first_touch_identifier;
create trigger first_touch_identifier_had_click
  before insert or update on inquiry.first_touch_identifier
  for each row execute function inquiry.had_click_mark();

create or replace function inquiry.touch_click_id_marks_lead() returns trigger
  language plpgsql
  set search_path = pg_catalog
  as $$
begin
  update inquiry.first_touch_identifier i set had_click_ids = i.had_click_ids || new.name
   where i.tenant_id = new.tenant_id and i.inquiry_id = new.inquiry_id
     and i.had_click_ids is not null and not (new.name = any (i.had_click_ids));
  return null;
end
$$;
revoke all on function inquiry.touch_click_id_marks_lead() from public;
drop trigger if exists touch_click_id_marks_lead on inquiry.touch_click_id;
create trigger touch_click_id_marks_lead
  after insert on inquiry.touch_click_id
  for each row execute function inquiry.touch_click_id_marks_lead();

grant update (had_click_ids) on inquiry.first_touch_identifier to crm_app;

-- ============================================================================================================================
-- Part B (B6c): an admin Task names its automation.
--
--  * task.task.workflow_id: the automation an `admin_alert` Task is about, written once when the Task is made (the engine's
--    notices, and the restore notice about new visits, which has no run). null for every other Task and for Tasks made
--    before this migration (their automation is still found through workflow_run_id). An id, never a name.
--  * Write-once like workflow_run_id: crm_app keeps select and insert on task.task (000025), no update grant for it. No
--    foreign key across schemas (as workflow_run_id); the reading route checks the automation in the caller's tenant.
alter table task.task add column if not exists workflow_id uuid;

-- ============================================================================================================================
-- Part C (M12-06b-F1): the visit type text from Unite can be replaced after an erasure.
--
--  * platform.unite_visit_type_map.raw_value is the visit type text exactly as Unite sent it (000034). After an erasure that text
--    must be replaced (it can name the person), so crm_app may update raw_value, that column only. Same role and style as
--    000034 (column-level updates, least privilege); every other column keeps its grant. The length check and the unique rule
--    (tenant, connection, raw_value) of 000034 hold for every update; row level security is unchanged.
grant update (raw_value) on platform.unite_visit_type_map to crm_app;

-- ============================================================================================================================
-- Part D (M16-14a): a Google sign-in remembers the connection it saw when it began.
--
--  * adresult.google_sign_in.seen_connection_id / seen_version: the Google connection and its version (as
--    adresult.connection.version, an integer) at the start of the sign-in, so its end can tell whether the connection changed
--    meanwhile. Both nullable (no connection yet; a sign-in from before this migration), written on insert only.
--  * Rights as for the other insert-only columns of this table (000093): the table-wide select, insert and delete of crm_app
--    cover them; the only update grant stays used_at. Ids and a number, never a token. No foreign key: a sign-in lives 10
--    minutes and must not hold a connection's deletion back (as member_id, 000093).
alter table adresult.google_sign_in add column if not exists seen_connection_id uuid;
alter table adresult.google_sign_in add column if not exists seen_version integer;

-- ============================================================================================================================
-- SUPPORTED_SCHEMA {min: 97, latest: 97}: the export, the restore and the move name had_click_ids and workflow_id, and the
-- condition reads had_click_ids, which schema 96 does not have (42703 on 96). An older build keeps working on 97: it names neither
-- column (had_click_ids is set by the triggers, workflow_id stays null).
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 97';

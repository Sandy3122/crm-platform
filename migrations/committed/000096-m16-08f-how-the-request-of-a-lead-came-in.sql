--! Previous: sha1:fce999b99805d18b16cd3bd4d06c9d19d20ba285
--! Hash: sha1:e8db80fcc1ec6172c5e5208aef842353cc0e6549
--! Message: M16-08f: how the request of a lead came in

-- M16-08f F2a: how a lead's request came in (decision on point 2 of the F2 plan check, 2026-12-26). Expand only, re-runnable.
--
--  * inquiry.first_touch.request_channel: `website` (a website form), `webhook` (an incoming webhook) or `meta_form` (a Meta
--    lead form), written by lead intake only, once, when the lead is made; null for every other lead (typed by staff, sent
--    through the public API, made before this migration) and never set later. A code, never a value. An automatic answer to a
--    new lead (05f section 47 point 1) needs it: it tells a real request of the person from a load of old leads, which the
--    provenance alone cannot (`captured` is also written for staff and API leads).
--  * The table stays write-once: crm_app keeps select and insert (000023), no update. The table-wide grant covers the column.
--  * No backfill: an older lead cannot be told apart, so it stays null (no automatic answer, which an old lead is too late for
--    anyway).
--
-- Locks: ADD COLUMN without a default and ADD CONSTRAINT ... NOT VALID change the catalogue only (ACCESS EXCLUSIVE, the wait for
-- it bounded by lock_timeout). VALIDATE reads the table once; inside this migration's transaction that lock is still held while
-- it does, so readers and writers of first_touch wait that long (as in 000083 and 000090). One row per lead and nothing deployed:
-- the table is small. Give up loudly rather than queue behind a long transaction.
set local lock_timeout = '5s';

alter table inquiry.first_touch add column if not exists request_channel text;

do $m16_08f2a$
begin
  if not exists (select 1 from pg_constraint where conname = 'first_touch_request_channel_known'
                  and conrelid = 'inquiry.first_touch'::regclass) then
    alter table inquiry.first_touch add constraint first_touch_request_channel_known
      check (request_channel is null or request_channel in ('website', 'webhook', 'meta_form')) not valid;
  end if;
end
$m16_08f2a$;

alter table inquiry.first_touch validate constraint first_touch_request_channel_known;

-- SUPPORTED_SCHEMA {min: 96, latest: 96}: lead intake writes request_channel and the export, the restore and the move read it,
-- which schema 95 does not have (42703 on 95). An older build keeps working on 96: it does not name the column, which is null.
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 96';

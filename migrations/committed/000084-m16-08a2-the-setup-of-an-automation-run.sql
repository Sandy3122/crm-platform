--! Previous: sha1:71adb2dbf703a3580b948902e8cd80958b2bbb77
--! Hash: sha1:cfcd440c85212bd845c82d21a140260cb2c1770f
--! Message: M16-08a2 the Setup of an automation run

-- Write the migration here. Expand/contract only (PADR-025).

-- M16-08a2 (PADR-101 amendment 2, migration 000084 on top of 000083 of M16-02): an automation runs Setup by Setup. Each Setup
-- has its own run, which stores the Setup's id; the run that reaches its first pause or its end starts the next Setup.
--  * Three columns, all empty and without a default, so code from before this migration goes on writing nothing there:
--      setup_id          the Setup of this run, by its id. Empty = the first Setup of the run's version (every run made before
--                        this migration), or a run stopped before any Setup (a chain past its depth, a damaged definition);
--      next_setup_id     the Setup this run must still start: the place a pass has reached. Empty = nothing to hand on;
--      setup_checked_at  when the Setup's conditions were judged (once, when it starts).
--    No backfill: a migration sees no tenant rows (FORCE row level security, no tenant), and empty is read correctly for good.
--  * Both uniqueness rules count per Setup. The new ones go in BEFORE the old ones go, so there is no moment without one; an
--    empty Setup id counts as `setup_1`, the id an automation made before M16 is read with. Old code inserts with a bare
--    `on conflict do nothing` (no target), so it goes on working against the new indexes.
--  * The old rules must go: they would refuse the run of Setup 2 (same event, same record). After runs of several Setups
--    exist they cannot come back: roll back code, not this schema.
--  * The length checks are added `not valid`: no table scan under the lock; every new write is checked.
--    They stay unvalidated until a later migration of its own; every row from before is empty there.
--  * The indexes are built non-concurrently, which is acceptable ONLY while nothing is deployed (the rule of 000043). `add column`
--    takes an ACCESS EXCLUSIVE lock and keeps it to the end of the transaction, so reads of the table wait as well: about 17 s
--    for 2 million runs (measured). lock_timeout limits only the wait for the lock, not how long it is held. Once a release is
--    deployed, a change like this one builds the indexes concurrently in a `--! no-transaction` migration.
-- Re-runnable: every step checks first.
set local lock_timeout = '5s';

alter table platform.workflow_run add column if not exists setup_id text;
alter table platform.workflow_run add column if not exists next_setup_id text;
alter table platform.workflow_run add column if not exists setup_checked_at timestamptz;

do $migration$
begin
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'platform.workflow_run'::regclass and conname = 'workflow_run_setup_id_length'
  ) then
    alter table platform.workflow_run
      add constraint workflow_run_setup_id_length check (length(setup_id) between 1 and 64) not valid;
  end if;
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'platform.workflow_run'::regclass and conname = 'workflow_run_next_setup_id_length'
  ) then
    alter table platform.workflow_run
      add constraint workflow_run_next_setup_id_length check (length(next_setup_id) between 1 and 64) not valid;
  end if;
end
$migration$;

-- a run starts once per (workflow version, trigger event, Setup): the same event delivered again starts nothing new
create unique index if not exists workflow_run_start_once on platform.workflow_run
  (tenant_id, workflow_id, workflow_version, trigger_event_id, coalesce(setup_id, 'setup_1'));
-- at most one waiting run per (workflow, record, Setup): a six-month recall of Setup 1 is not started twice
create unique index if not exists workflow_run_one_active_setup on platform.workflow_run
  (tenant_id, workflow_id, entity_id, coalesce(setup_id, 'setup_1'))
  where state = 'waiting';

alter table platform.workflow_run drop constraint if exists workflow_run_tenant_id_workflow_id_workflow_version_trigger_key;
drop index if exists platform.workflow_run_one_active;

-- the published read view (PADR-034) gets the Setup at its end: ids and codes only, never a Setup's title
create or replace view platform.rv_workflow_run_fact with (security_invoker = true) as
  select tenant_id, id, workflow_id, workflow_version, entity_type, entity_id, origin, chain_depth, state,
         reason, created_at, updated_at, setup_id
  from platform.workflow_run;
grant select on platform.rv_workflow_run_fact to crm_app;

-- SUPPORTED_SCHEMA {min: 84, latest: 84}: the engine writes and reads the three columns on every run.
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 84';

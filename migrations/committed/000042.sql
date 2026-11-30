--! Previous: sha1:6a68106b8e23fa67630a14359f91e36377ede828
--! Hash: sha1:1f3e9ed5937164443e71a02bdd8a6920ab8b3c5f

-- M6 slice D (PADR-051 05d 113-118, PADR-022, PADR-084): a real `blocked` run state, run history retention, and the
-- monthly automation-action counter. Expand only; nothing is dropped or rewritten.
set local lock_timeout = '5s';

-- 1. Monthly usage counters (PADR-022). One row per tenant, counter name and month (UTC, first day).
-- `warned` is the highest warning already raised (0, 80, 95 or 100), so a warning is raised once per month;
-- `over_since` is when 100% was first reached, which starts the 7-day grace.
do $m6d$
begin
  if to_regclass('platform.usage_counter') is not null then
    return;
  end if;
  create table platform.usage_counter (
    tenant_id   uuid not null default platform.current_tenant_id() references platform.tenant (id),
    name        text not null check (name ~ '^[a-z][a-z0-9_]{2,63}$'),
    period      date not null check (extract(day from period) = 1),
    used        bigint not null default 0 check (used >= 0),
    warned      smallint not null default 0 check (warned in (0, 80, 95, 100)),
    over_since  timestamptz,
    updated_at  timestamptz not null,
    primary key (tenant_id, name, period)
  );
  call platform.protect_tenant_table('platform.usage_counter');
  grant select, insert, update on platform.usage_counter to crm_app;
end
$m6d$ language plpgsql;

-- 2. Retention (PADR-084; owner 2026-11-29: runs and run facts 13 months, per-step history 90 days, the action
-- log goes with its run). crm_app may now DELETE these three tables; the pruner (src/platform/automation/
-- retention.ts) is the only code that does, and only rows past the cutoff. The action log stays never-rewritten
-- (no update grant).
grant delete on platform.workflow_run, platform.workflow_run_step, platform.workflow_action_log to crm_app;
-- Indexes for the pruner. Non-concurrent on purpose: M6 is not deployed, so these tables are small and unused
-- by a live release (migration-reviewer 2026-11-29); once live, a further index here needs `create index
-- concurrently` in its own `--! no-transaction` migration. The action-log index serves the foreign-key check of
-- every deleted run (that check ignores row security and would scan the whole table across tenants) and the
-- pruner's own delete of a run's log lines.
create index if not exists workflow_action_log_run on platform.workflow_action_log (tenant_id, run_id);
create index if not exists workflow_run_finished on platform.workflow_run (tenant_id, updated_at)
  where state <> 'waiting';
create index if not exists workflow_run_step_age on platform.workflow_run_step (tenant_id, created_at);

-- 3. A run stopped by a condition is `blocked`, not `exited` (M6-04 stored it as exited + a `blocked_*` reason; the
-- reason keeps the code, the state now says what happened). Widened NOT VALID: no table scan under the lock,
-- existing rows are not re-checked, every new write is. Runs blocked before this migration stay `exited` (a
-- migration runs under FORCE row security with no tenant and cannot backfill); a reader counts those as blocked
-- by reason. Placed last so its ACCESS EXCLUSIVE lock is held for one statement only.
alter table platform.workflow_run
  drop constraint if exists workflow_run_state_check,
  add constraint workflow_run_state_check
    check (state in ('waiting', 'completed', 'exited', 'dropped', 'blocked'))
    not valid;

create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 42';

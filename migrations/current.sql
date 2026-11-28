-- M6-02 (PADR-074, PADR-082 point 5): a new terminal work-item state `withheld` for the completion and delivery
-- fence — a handler that finishes but whose result is held back because the starting Membership is gone by the
-- time it completes. (PADR-074's "the kind's permission again" is not built here: no WorkKind field declares a
-- permission to re-check today; the fence re-checks Membership only. Open for a later task if a kind needs it.)
-- Expand only: existing states unchanged; the new state is added to the check constraint only. The
-- `work_item_finished` partial index is left as `where state in ('done', 'dropped')` (000001): nothing reads it
-- today (no pruner exists yet, migration-reviewer 2026-11-28), and rebuilding it non-concurrently would take an
-- ACCESS EXCLUSIVE lock on the live work queue for the whole build. When a pruner needs `withheld` in it, add a
-- second, wider index with `create index concurrently` in its own `--! no-transaction` migration instead.

set local lock_timeout = '5s';

alter table platform.work_item
  drop constraint if exists work_item_state_check,
  add constraint work_item_state_check
    check (state in ('ready', 'claimed', 'done', 'failed', 'dead', 'dropped', 'outcome_unknown', 'withheld'))
    not valid;

-- M6-03 (PADR-051 `05d` 81-83, 89, 113-118, 134-138, 170): workflow versions and lifecycle. Expand only.
-- `platform.workflow` stays the live copy (its definition/trigger_event/allow_chained/version columns are what a
-- run pins to and the event consumer reads); new draft_* columns hold an edit in progress, never touched by a run.
-- `platform.workflow_version` is the immutable publish history: one row per published version, select+insert only
-- for crm_app (no update, no delete grant) — a raw UPDATE or DELETE from crm_app fails with 42501, which is this
-- table's immutability proof (the `tools/checks/db-catalog.ts` APPEND_ONLY list entry is the owner's to add).
-- `platform.workflow_run_step` and the `rv_workflow_run_fact` view are schema only here: nothing writes to the
-- step table or reads the view's full shape yet (that is M6-11's "history writers"); they exist now so the A1
-- coverage and the isolation shape are settled before the write paths are built.
do $m603$
begin
  if to_regclass('platform.workflow_version') is not null then
    return;
  end if;

  alter table platform.workflow
    add column draft_definition    jsonb,
    add column draft_trigger_event text check (draft_trigger_event ~ '^[a-z][a-z0-9_.]{2,63}$'),
    add column draft_allow_chained boolean,
    add column draft_updated_at    timestamptz;
  alter table platform.workflow
    add constraint workflow_draft_definition_shape
      check (draft_definition is null or jsonb_typeof(draft_definition) = 'object');
  alter table platform.workflow
    drop constraint if exists workflow_status_check,
    add constraint workflow_status_check
      check (status in ('draft', 'active', 'paused', 'archived'))
      not valid;
  -- the existing status check is unnamed (inline on the column); the widened one above replaces it going
  -- forward, and the inline default stays 'active' so a brand-new row that skips draft still behaves as before.

  create table platform.workflow_version (
    tenant_id      uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id             uuid not null default uuidv7(),
    workflow_id    uuid not null,
    version        integer not null check (version >= 1),
    definition     jsonb not null check (jsonb_typeof(definition) = 'object'),
    trigger_event  text not null check (trigger_event ~ '^[a-z][a-z0-9_.]{2,63}$'),
    allow_chained  boolean not null,
    content_hash   text not null check (length(content_hash) between 1 and 128),
    published_by   uuid, -- a membership id; null for system/seeded publishes (no foreign key: see PADR-003 note)
    published_at   timestamptz not null,
    primary key (tenant_id, id),
    unique (tenant_id, workflow_id, version),
    foreign key (tenant_id, workflow_id) references platform.workflow (tenant_id, id)
  );
  call platform.protect_tenant_table('platform.workflow_version');
  grant select, insert on platform.workflow_version to crm_app;

  -- Backfill (isolation-auditor, 2026-11-28): any workflow already published before this migration has no
  -- workflow_version row yet, and the step executor now refuses to run a step with none (dead,
  -- workflow_version_not_found) — a silent stop for every in-flight run on a database that is not empty.
  -- published_by is left null for this backfill (no actor to attribute it to); published_at reuses the
  -- workflow's own created_at, since that is the only time this build knows for a pre-existing publish.
  insert into platform.workflow_version
    (tenant_id, workflow_id, version, definition, trigger_event, allow_chained, content_hash, published_by,
     published_at)
  select tenant_id, id, version, definition, trigger_event, allow_chained,
         encode(sha256(definition::text::bytea), 'hex'), null, created_at
    from platform.workflow
    where status <> 'draft'
  on conflict do nothing;

  -- per-step run history (PADR-051 05d 113-118): ids, codes and times only, pruned at 90 days by M6-11.
  create table platform.workflow_run_step (
    tenant_id    uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id           uuid not null default uuidv7(),
    run_id       uuid not null,
    step_id      text not null check (length(step_id) between 1 and 64),
    outcome_code text not null check (length(outcome_code) between 1 and 64),
    created_at   timestamptz not null,
    primary key (tenant_id, id),
    foreign key (tenant_id, run_id) references platform.workflow_run (tenant_id, id)
  );
  create index workflow_run_step_run on platform.workflow_run_step (tenant_id, run_id);
  call platform.protect_tenant_table('platform.workflow_run_step');
  grant select, insert on platform.workflow_run_step to crm_app;

  -- Published read view (PADR-034): ids and outcomes only, for workflow analytics. Runs with the caller's own
  -- rights, so row level security still applies (same pattern as platform.booking_sync_state, 000035).
  create view platform.rv_workflow_run_fact with (security_invoker = true) as
    select tenant_id, id, workflow_id, workflow_version, entity_type, entity_id, origin, chain_depth, state,
           reason, created_at, updated_at
    from platform.workflow_run;
  grant select on platform.rv_workflow_run_fact to crm_app;
end
$m603$ language plpgsql;

create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 41';

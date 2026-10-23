--! Previous: sha1:f6a811fdc974dc24274bad4964b8118fb7a125fc
--! Hash: sha1:1717f0cc9bd9cbdbfec8d10e48ab63c6dbbda3fe
--! Message: workflow engine tables, booking rebooking link, schema version 8

-- Write the migration here. Expand/contract only (PADR-025).

-- S17-13 (PADR-051, 05e §12.1): the workflow engine's tables. Additive only: three new tables and one nullable column.
-- Run history stores IDs, codes and times only (no message text, no personal data). Step parameters in `definition`
-- are fixed codes chosen from the platform catalogue, never message text or personal data. Times come from the platform
-- clock: there are no database defaults for them. The block makes the file safe to run again.
do $migration$
begin
  if to_regclass('platform.workflow') is not null then
    return;
  end if;

  -- a rebooking link on the old booking (PADR-046 grace hold): the cancel of a booking that was moved in an
  -- external system is "rebooked", not "attendee cancelled"
  alter table platform.booking add column rebooked_booking_id uuid;
  -- booking is small before launch, so the foreign key is added in one step; on a large table add it NOT VALID
  alter table platform.booking add constraint booking_rebooked_fk
    foreign key (tenant_id, rebooked_booking_id) references platform.booking (tenant_id, id);
  alter table platform.booking add constraint booking_rebooked_not_self check (rebooked_booking_id is distinct from id);

  create table platform.workflow (
    tenant_id      uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id             uuid not null default uuidv7(),
    name           text not null check (length(name) between 1 and 200),
    trigger_event  text not null check (trigger_event ~ '^[a-z][a-z0-9_.]{2,63}$'),
    definition     jsonb not null check (jsonb_typeof(definition) = 'object'),
    -- may start from an event another workflow's action caused (needs workflows.publish_chained)
    allow_chained  boolean not null default false,
    status         text not null default 'active' check (status in ('active', 'paused')),
    pause_reason   text check (length(pause_reason) between 1 and 100),
    version        integer not null default 1,
    created_at     timestamptz not null,
    primary key (tenant_id, id),
    unique (tenant_id, name)
  );
  call platform.protect_tenant_table('platform.workflow');
  grant select, insert, update on platform.workflow to crm_app;

  create table platform.workflow_run (
    tenant_id         uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id                uuid not null default uuidv7(),
    workflow_id       uuid not null,
    workflow_version  integer not null,
    entity_type       text not null,
    entity_id         uuid not null,
    trigger_event_id  uuid not null,
    -- the record version the trigger event reported (PADR-051 run history)
    trigger_entity_version bigint not null,
    origin            text not null check (origin in ('user', 'integration', 'automation', 'assistant', 'sync', 'system')),
    chain_depth       smallint not null check (chain_depth >= 0),
    state             text not null default 'waiting'
                      check (state in ('waiting', 'completed', 'exited', 'dropped')),
    reason            text check (length(reason) between 1 and 100),
    step_index        integer not null default 0,
    grace_pending     boolean not null default false,
    anchor_value      timestamptz,
    deadline          timestamptz,
    correlation_id    uuid not null,
    created_at        timestamptz not null,
    updated_at        timestamptz not null,
    primary key (tenant_id, id),
    foreign key (tenant_id, workflow_id) references platform.workflow (tenant_id, id),
    -- a run starts once per (workflow version, trigger event)
    unique (tenant_id, workflow_id, workflow_version, trigger_event_id)
  );
  -- at most one active run per (workflow, record)
  create unique index workflow_run_one_active on platform.workflow_run (tenant_id, workflow_id, entity_id)
    where state = 'waiting';
  create index workflow_run_entity on platform.workflow_run (tenant_id, entity_id) where state = 'waiting';
  call platform.protect_tenant_table('platform.workflow_run');
  grant select, insert, update on platform.workflow_run to crm_app;

  -- one row per action that was performed; the unique execution key (run, step, anchor value) is what makes a
  -- retried step send once
  create table platform.workflow_action_log (
    tenant_id      uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id             uuid not null default uuidv7(),
    workflow_id    uuid not null,
    run_id         uuid not null,
    step_id        text not null check (length(step_id) between 1 and 64),
    action         text not null check (length(action) between 1 and 64),
    execution_key  text not null check (length(execution_key) between 1 and 200),
    created_at     timestamptz not null,
    primary key (tenant_id, id),
    unique (tenant_id, execution_key),
    foreign key (tenant_id, run_id) references platform.workflow_run (tenant_id, id)
  );
  create index workflow_action_log_rate on platform.workflow_action_log (tenant_id, workflow_id, created_at);
  call platform.protect_tenant_table('platform.workflow_action_log');
  grant select, insert on platform.workflow_action_log to crm_app;
end
$migration$;

-- Every migration replaces this function with its own number (a test keeps it equal to the latest file).
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 8';

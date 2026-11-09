--! Previous: sha1:d08ea752acdb1c5acb93036b5e7bc0043c4801c9
--! Hash: sha1:5ba1f38dc8df7725a4faf31ebb8aea396a4c2e53
--! Message: task schema: Task core record, state machine, automation create_task action; schema version 25

-- Write the migration here. Expand/contract only (PADR-025).

-- M1-12: Task (PADR-014: Task is a core record; CR-020; PADR-051 automation create_task). New schema "task" and one new
-- tenant table; no change to existing ones.
--  * task.task: a piece of work for staff. It may stand alone or name a Contact, an Inquiry and a visit (booking).
--    location_id is the permission scope (null = tenant-wide: needs a tenant-wide grant). States open, done, cancelled;
--    a done task can be reopened. title and completion_note are free text: never in the feed, audit, logs or the
--    idempotency store, and cleared when the Contact is erased (05b:307).
--  * execution_key makes an automation step or a deadline task idempotent: a retried step, a repeated or concurrent
--    call with the same key finds the existing task (unique per tenant, 05d:103-104).
-- Guarded so it can run again on a database that already has it (db:watch, then db:commit).
set local lock_timeout = '5s';

do $migration$
begin
  if to_regclass('task.task') is not null then
    return;
  end if;

  create schema if not exists task;

  create table task.task (
    tenant_id               uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id                      uuid default uuidv7(),
    location_id             uuid,
    contact_id              uuid,
    inquiry_id              uuid,
    assignee_membership_id  uuid,
    due_at                  timestamptz,
    state                   text not null default 'open' check (state in ('open', 'done', 'cancelled')),
    -- a short CODE (follow_up, deadline, admin_alert, manual ...); never free text
    type_code               text not null check (type_code ~ '^[a-z][a-z0-9_.:-]{0,63}$'),
    title                   text check (char_length(title) <= 200),
    completion_note         text check (char_length(completion_note) <= 500),
    origin                  text not null check (origin in ('user', 'integration', 'automation', 'assistant', 'sync',
                                                            'system', 'restore', 'migration', 'import',
                                                            'parameter_change')),
    workflow_run_id         uuid,
    execution_key           text check (char_length(execution_key) between 1 and 200),
    booking_id              uuid,
    done_at                 timestamptz,
    done_by                 uuid,
    cancelled_at            timestamptz,
    version                 integer not null default 1 check (version >= 1),
    created_at              timestamptz not null,
    updated_at              timestamptz not null,
    primary key (tenant_id, id),
    constraint task_done_iff_done_at check ((state = 'done') = (done_at is not null)),
    constraint task_cancelled_iff_cancelled_at check ((state = 'cancelled') = (cancelled_at is not null)),
    -- composite keys: a foreign key check ignores RLS, so a plain id could point into another tenant
    foreign key (tenant_id, location_id) references platform.location (tenant_id, id),
    foreign key (tenant_id, contact_id) references contact.contact (tenant_id, id),
    foreign key (tenant_id, inquiry_id) references inquiry.inquiry (tenant_id, id),
    foreign key (tenant_id, assignee_membership_id) references iam.membership (tenant_id, id),
    foreign key (tenant_id, booking_id) references platform.booking (tenant_id, id)
  );
  call platform.protect_tenant_table('task.task');
  create unique index task_execution_key_uq on task.task (tenant_id, execution_key) where execution_key is not null;
  create index task_assignee_state_idx on task.task (tenant_id, assignee_membership_id, state);
  create index task_contact_idx on task.task (tenant_id, contact_id);
  create index task_inquiry_idx on task.task (tenant_id, inquiry_id);
  create index task_open_due_idx on task.task (tenant_id, due_at) where state = 'open';
  create index task_booking_idx on task.task (tenant_id, booking_id) where booking_id is not null;
  create index task_location_idx on task.task (tenant_id, location_id) where location_id is not null;
end
$migration$;

-- Repeatable as written (the schema grant is outside the guard on purpose). id, tenant, created_at and how the task
-- came to be (origin, workflow run, execution key, type) are set once.
grant usage on schema task to crm_app;
revoke all on task.task from crm_app;
grant select, insert on task.task to crm_app;
grant update (location_id, contact_id, inquiry_id, assignee_membership_id, due_at, state, title, completion_note,
  booking_id, done_at, done_by, cancelled_at, version, updated_at) on task.task to crm_app;

create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 25';

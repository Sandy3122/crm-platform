--! Previous: sha1:10e5becaf9acf514e4f59dcadfcf817be076b2b3
--! Hash: sha1:d607b227b9b263aaf98ed57fcf5442a5fab7ef6c
--! Message: UI1-10: bulk change-stage job tables (inquiry.bulk_job, inquiry.bulk_job_item)

-- Write the migration here. Expand/contract only (PADR-025).

-- UI1-10: bulk change-stage of Inquiries (PADR-005, 049). Expand only: two new tables, nothing else changes.
--  * inquiry.bulk_job: one bulk change a person started, the ids it was asked for (at most 200) and its progress.
--    Only the progress columns can change (state, counters, cursor, finished_at); nothing is ever deleted.
--  * inquiry.bulk_job_item: one outcome per requested id (insert only). The id is the one the caller sent, so it has
--    no key to inquiry.inquiry (an unknown id or another tenant's id is recorded as `not_found`).
-- The work item carries no payload: the handler reads the ids from the job. Ids and codes only, never names or text.
-- Times come from the platform clock (no business defaults). Guarded so it can run again (db:watch, then db:commit).
set local lock_timeout = '5s';

do $migration$
begin
  if to_regclass('inquiry.bulk_job') is not null then
    return;
  end if;

  create table inquiry.bulk_job (
    tenant_id       uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id              uuid default uuidv7(),
    state           text not null check (state in ('running', 'done', 'failed', 'cancelled')),
    stage_id        uuid not null,
    lost_reason_id  uuid,
    -- the requested ids, in the order they are worked (sorted); the work item holds none
    ids             uuid[] not null default '{}',
    planned         integer not null check (planned >= 0),
    changed         integer not null default 0 check (changed >= 0),
    skipped         integer not null default 0 check (skipped >= 0),
    failed          integer not null default 0 check (failed >= 0),
    -- the last id worked (ids are worked in order): a retry resumes after it and never counts an id twice
    cursor          uuid,
    -- the Membership that started it; no key: history outlives a removed Membership
    started_by      uuid not null,
    started_at      timestamptz not null,
    finished_at     timestamptz,
    primary key (tenant_id, id),
    constraint bulk_job_ids_cap check (cardinality(ids) <= 200),
    constraint bulk_job_counts check (changed + skipped + failed <= planned),
    constraint bulk_job_finished check ((state = 'running') = (finished_at is null)),
    foreign key (tenant_id, stage_id) references inquiry.stage (tenant_id, id),
    foreign key (tenant_id, lost_reason_id) references inquiry.lost_reason (tenant_id, id)
  );
  call platform.protect_tenant_table('inquiry.bulk_job');
  -- at most one bulk job runs per tenant (the apply route answers 409 request_in_progress first)
  create unique index bulk_job_one_running_idx on inquiry.bulk_job (tenant_id) where state = 'running';

  create table inquiry.bulk_job_item (
    tenant_id   uuid not null default platform.current_tenant_id() references platform.tenant (id),
    job_id      uuid not null,
    inquiry_id  uuid not null,
    outcome     text not null
      check (outcome in ('changed', 'skipped_already', 'not_found', 'not_permitted', 'invalid', 'failed')),
    code        text check (code ~ '^[a-z0-9_.:-]{1,64}$'),
    primary key (tenant_id, job_id, inquiry_id),
    foreign key (tenant_id, job_id) references inquiry.bulk_job (tenant_id, id)
  );
  call platform.protect_tenant_table('inquiry.bulk_job_item');
end
$migration$;

revoke all on inquiry.bulk_job, inquiry.bulk_job_item from crm_app;
-- only the progress of a job moves; an item is written once
grant select, insert on inquiry.bulk_job, inquiry.bulk_job_item to crm_app;
grant update (state, changed, skipped, failed, cursor, finished_at) on inquiry.bulk_job to crm_app;

create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 29';

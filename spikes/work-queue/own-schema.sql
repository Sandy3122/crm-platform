-- Spike: own dispatcher over a tenant-scoped work table (PADR-049, PADR-019 Stage 08, PADR-003).
-- Run as the owner (migration) role. Not product code; the M0 migration is written from this.

drop schema if exists app cascade;
do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'spike_app') then create role spike_app login nobypassrls; end if;
  if not exists (select 1 from pg_roles where rolname = 'spike_dispatcher') then create role spike_dispatcher login nobypassrls; end if;
end $$;

create schema app;
grant usage on schema app to spike_app, spike_dispatcher;

-- Platform table: per-tenant runtime state the dispatcher may read (pause primitive, PADR-031).
create table app.tenant_runtime (
  tenant_id uuid primary key,
  paused boolean not null default false
);
grant select (tenant_id, paused) on app.tenant_runtime to spike_dispatcher;
grant select on app.tenant_runtime to spike_app;

create table app.work_item (
  id               uuid primary key default uuidv7(),
  tenant_id        uuid not null default nullif(current_setting('app.tenant_id', true), '')::uuid,
  kind             text not null,
  pool             text not null check (pool in ('a','b','c','d','e')),
  priority         smallint not null check (priority between 0 and 3),
  ordering_key     text,
  runs_when_paused boolean not null default false,
  not_before       timestamptz not null default now(),
  drop_after       timestamptz,
  state            text not null default 'ready'
                   check (state in ('ready','claimed','done','failed','dead','dropped')),
  attempt          integer not null default 0,
  claimed_by       text,
  claimed_at       timestamptz,
  lease_until      timestamptz,
  ref_id           uuid,             -- owning module's record (metadata only)
  last_error_code  text,
  created_at       timestamptz not null default now()
);

-- Ordering key: at most one claimed item per (tenant, key). Impossible, not unlikely.
create unique index work_item_one_claimed_per_key
  on app.work_item (tenant_id, ordering_key)
  where state = 'claimed' and ordering_key is not null;

-- Discovery index: due items per pool, tenant first so per-tenant picks are index scans.
create index work_item_due on app.work_item (pool, tenant_id, priority, not_before)
  where state = 'ready';
create index work_item_claimed on app.work_item (pool, tenant_id, lease_until)
  where state = 'claimed';
-- Fairness: when each tenant was last served in a pool (least recently served goes first).
create index work_item_served on app.work_item (pool, tenant_id, claimed_at);

alter table app.work_item enable row level security;
alter table app.work_item force row level security;

-- Standard policy (PADR-003). nullif(...) makes a missing context return no rows instead of an error.
create policy tenant_isolation on app.work_item
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

-- Approved deviation (PADR-019): discovery across tenants for the dispatcher role only.
create policy dispatcher_discovery on app.work_item for select to spike_dispatcher using (true);
create policy dispatcher_claim on app.work_item for update to spike_dispatcher using (true) with check (true);

grant select, insert, update on app.work_item to spike_app;   -- no delete for the app in the spike
-- Dispatcher: scheduling columns only; UPDATE on claim columns only (FOR UPDATE needs UPDATE privilege).
grant select (id, tenant_id, kind, pool, priority, ordering_key, runs_when_paused,
              not_before, drop_after, state, attempt, lease_until, claimed_at)
  on app.work_item to spike_dispatcher;
grant update (state, attempt, claimed_by, claimed_at, lease_until) on app.work_item to spike_dispatcher;

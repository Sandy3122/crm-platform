--! Previous: -
--! Hash: sha1:9fce1cd17f94e3c84bddec8b3c38fc18508a7d4e
--! Message: m0 foundation part 1

-- M0 foundation, part 1: tenant context, tenancy, identity, work table, outbox, change feed,
-- audit log, idempotency (PADR-003, 005, 010, 019, 021, 031, 039, 043, 049; claude/14 section 3).
-- Every table with tenant_id: ENABLE + FORCE + the standard policy (checked by tools/checks/db-catalog.ts).

------------------------------------------------------------------------------------------------
-- Schemas: one per module that owns tables (PADR-016). Feature modules add theirs later.
------------------------------------------------------------------------------------------------
create schema platform;
create schema iam;
grant usage on schema platform to crm_app, crm_dispatcher, crm_provisioner;
grant usage on schema iam to crm_app, crm_provisioner;

------------------------------------------------------------------------------------------------
-- Tenant context (PADR-003). Set only by the tenant-transaction helper with SET LOCAL semantics
-- (set_config(..., true)). A reused pooled connection reverts the setting to '', so nullif makes a
-- missing context read as NULL: reads return no rows, writes fail on the NOT NULL tenant_id.
------------------------------------------------------------------------------------------------
create function platform.current_tenant_id() returns uuid
  language sql stable parallel safe
  as $$ select nullif(pg_catalog.current_setting('app.tenant_id', true), '')::uuid $$;
grant execute on function platform.current_tenant_id() to crm_app, crm_dispatcher, crm_provisioner;

-- Used by migrations only: ENABLE + FORCE + the one standard policy.
create procedure platform.protect_tenant_table(t regclass)
  language plpgsql
  as $$
begin
  execute format('alter table %s enable row level security', t);
  execute format('alter table %s force row level security', t);
  execute format('create policy tenant_isolation on %s using (tenant_id = platform.current_tenant_id())', t);
end
$$;
revoke all on procedure platform.protect_tenant_table(regclass) from public;

------------------------------------------------------------------------------------------------
-- Tenancy (PADR-015, PADR-021, PADR-031, PADR-060)
------------------------------------------------------------------------------------------------
create table platform.tenant (
  id                uuid primary key default uuidv7(),
  name              text not null check (length(name) between 1 and 200),
  country_code      text not null check (country_code ~ '^[A-Z]{2}$'),
  state             text not null default 'provisioning'
                    check (state in ('provisioning', 'active', 'suspended', 'offboarding', 'deleted')),
  mode              text not null default 'normal' check (mode in ('normal', 'maintenance')),
  created_at        timestamptz not null default now(),
  state_changed_at  timestamptz not null default now()
);
alter table platform.tenant enable row level security;
alter table platform.tenant force row level security;
-- Approved deviations (db-catalog.ts lists them): a tenant sees its own row; the dispatcher reads
-- state and mode of every tenant (pause behaviour); the provisioner creates tenants.
create policy tenant_self on platform.tenant using (id = platform.current_tenant_id());
create policy dispatcher_runtime on platform.tenant for select to crm_dispatcher using (true);
create policy provisioner_create on platform.tenant for insert to crm_provisioner with check (true);
grant select on platform.tenant to crm_app;
grant select (id, state, mode) on platform.tenant to crm_dispatcher;
grant insert on platform.tenant to crm_provisioner;
grant select (id) on platform.tenant to crm_provisioner;

create table platform.location (
  tenant_id      uuid not null default platform.current_tenant_id() references platform.tenant (id),
  id             uuid primary key default uuidv7(),
  name           text not null check (length(name) between 1 and 200),
  country_code   text not null check (country_code ~ '^[A-Z]{2}$'),
  time_zone      text not null,
  phone_country  text not null check (phone_country ~ '^[A-Z]{2}$'),
  created_at     timestamptz not null default now(),
  unique (tenant_id, name)
);
call platform.protect_tenant_table('platform.location');
grant select, insert, update on platform.location to crm_app;
grant insert on platform.location to crm_provisioner;

------------------------------------------------------------------------------------------------
-- Identity and access (PADR-010, PADR-019, PADR-039, PADR-044). Keycloak answers "who"; the CRM
-- answers "may they, in this tenant, now". No personal data here: names and e-mail stay in Keycloak.
------------------------------------------------------------------------------------------------
create table iam.identity (
  id          uuid primary key default uuidv7(),
  issuer      text not null,
  subject     text not null,
  created_at  timestamptz not null default now(),
  unique (issuer, subject)
);
grant select, insert on iam.identity to crm_app;
grant select, insert on iam.identity to crm_provisioner;

create table iam.membership (
  tenant_id    uuid not null default platform.current_tenant_id() references platform.tenant (id),
  id           uuid primary key default uuidv7(),
  identity_id  uuid not null references iam.identity (id),
  kind         text not null default 'staff' check (kind in ('staff', 'operator')),
  status       text not null default 'active' check (status in ('active', 'removed')),
  expires_at   timestamptz,
  created_at   timestamptz not null default now(),
  removed_at   timestamptz,
  unique (tenant_id, identity_id)
);
call platform.protect_tenant_table('iam.membership');
grant select, insert, update on iam.membership to crm_app;
grant insert on iam.membership to crm_provisioner;

-- Server-side staff sessions (PADR-039). The cookie is "s1.<tenant_id>.<secret>": the tenant part is
-- a selector only; the authority is the hash of the secret found under that tenant's RLS context.
create table iam.session (
  tenant_id         uuid not null default platform.current_tenant_id() references platform.tenant (id),
  id                uuid primary key default uuidv7(),
  token_hash        bytea not null,
  membership_id     uuid not null references iam.membership (id),
  authenticated_at  timestamptz not null,
  last_seen_at      timestamptz not null,
  ended_at          timestamptz,
  end_reason        text check (end_reason in ('logout', 'idle', 'overall', 'switched', 'revoked')),
  unique (tenant_id, token_hash)
);
call platform.protect_tenant_table('iam.session');
grant select, insert, update on iam.session to crm_app;

-- Service clients (PADR-044): tenant-owned machine identities; tokens bind one tenant and one client.
create table iam.service_client (
  tenant_id     uuid not null default platform.current_tenant_id() references platform.tenant (id),
  id            uuid primary key default uuidv7(),
  client_id     text not null,
  status        text not null default 'active' check (status in ('active', 'disabled')),
  created_at    timestamptz not null default now(),
  disabled_at   timestamptz,
  unique (tenant_id, client_id)
);
call platform.protect_tenant_table('iam.service_client');
grant select, insert, update on iam.service_client to crm_app;

------------------------------------------------------------------------------------------------
-- Work table (PADR-049; PADR-019 Stage 08; spike spikes/work-queue). Metadata only.
------------------------------------------------------------------------------------------------
create table platform.work_item (
  tenant_id            uuid not null default platform.current_tenant_id() references platform.tenant (id),
  id                   uuid primary key default uuidv7(),
  kind                 text not null,
  pool                 text not null check (pool in ('a', 'b', 'c', 'd', 'e')),
  priority             smallint not null check (priority between 0 and 3),
  ordering_key         text,
  dedupe_key           text,
  runs_in_maintenance  boolean not null default false,
  runs_when_suspended  boolean not null default false,
  not_before           timestamptz not null,
  drop_after           timestamptz,
  state                text not null default 'ready'
                       check (state in ('ready', 'claimed', 'done', 'failed', 'dead', 'dropped')),
  attempt              integer not null default 0,
  claimed_by           text,
  claimed_at           timestamptz,
  lease_until          timestamptz,
  ref_type             text,
  ref_id               uuid,
  membership_id        uuid,
  correlation_id       uuid not null,
  last_error_code      text,
  created_at           timestamptz not null default now(),
  finished_at          timestamptz
);
call platform.protect_tenant_table('platform.work_item');
-- one claimed item per ordering key: impossible, not merely unlikely
create unique index work_item_one_claimed_per_key on platform.work_item (tenant_id, ordering_key)
  where state = 'claimed' and ordering_key is not null;
-- coalescing: one ready item per (kind, dedupe key)
create unique index work_item_one_ready_per_dedupe on platform.work_item (tenant_id, kind, dedupe_key)
  where state = 'ready' and dedupe_key is not null;
create index work_item_due on platform.work_item (pool, tenant_id, priority, not_before) where state = 'ready';
create index work_item_claimed on platform.work_item (pool, tenant_id, lease_until) where state = 'claimed';
create index work_item_served on platform.work_item (pool, tenant_id, claimed_at);
create index work_item_finished on platform.work_item (finished_at) where state in ('done', 'dropped');

-- Approved deviation (PADR-019): discovery across tenants, scheduling columns, claim columns only.
create policy dispatcher_discovery on platform.work_item for select to crm_dispatcher using (true);
create policy dispatcher_claim on platform.work_item for update to crm_dispatcher using (true) with check (true);
grant select (id, tenant_id, kind, pool, priority, ordering_key, runs_in_maintenance, runs_when_suspended,
              not_before, drop_after, state, attempt, lease_until, claimed_at)
  on platform.work_item to crm_dispatcher;
grant update (state, attempt, claimed_by, claimed_at, lease_until) on platform.work_item to crm_dispatcher;
grant select, insert, update on platform.work_item to crm_app;

------------------------------------------------------------------------------------------------
-- Outbox: thin business events (PADR-005, PADR-016). Restore, migration, import and
-- parameter_change origins never emit them. Consumers record processed events in their own
-- transaction (idempotent by event ID).
------------------------------------------------------------------------------------------------
create table platform.business_event (
  tenant_id       uuid not null default platform.current_tenant_id() references platform.tenant (id),
  id              uuid primary key default uuidv7(),
  type            text not null,
  origin          text not null check (origin in ('user', 'integration', 'automation', 'assistant', 'sync', 'system')),
  entity_type     text not null,
  entity_id       uuid not null,
  entity_version  bigint not null,
  correlation_id  uuid not null,
  causation_id    uuid,
  chain_depth     smallint not null default 0 check (chain_depth >= 0),
  created_at      timestamptz not null default now()
);
call platform.protect_tenant_table('platform.business_event');
create index business_event_entity on platform.business_event (tenant_id, entity_type, entity_id);
grant select, insert on platform.business_event to crm_app;

create table platform.processed_event (
  tenant_id     uuid not null default platform.current_tenant_id() references platform.tenant (id),
  consumer      text not null,
  event_id      uuid not null,
  processed_at  timestamptz not null default now(),
  primary key (tenant_id, consumer, event_id)
);
call platform.protect_tenant_table('platform.processed_event');
grant select, insert on platform.processed_event to crm_app;

------------------------------------------------------------------------------------------------
-- Change feed (PADR-043): entries written in the changing transaction with that transaction's id;
-- the per-tenant sequencer numbers only entries whose transaction is older than every transaction
-- still in progress, so a slow transaction that commits late is never skipped.
------------------------------------------------------------------------------------------------
create table platform.change_entry (
  tenant_id       uuid not null default platform.current_tenant_id() references platform.tenant (id),
  id              uuid primary key default uuidv7(),
  xid             xid8 not null default pg_current_xact_id(),
  seq             bigint,
  entity_type     text not null,
  entity_id       uuid not null,
  entity_version  bigint not null,
  op              text not null check (op in ('created', 'updated', 'deleted', 'merged', 'erased')),
  origin          text not null check (origin in ('user', 'integration', 'automation', 'assistant', 'sync',
                                                   'system', 'restore', 'migration', 'import', 'parameter_change')),
  created_at      timestamptz not null default now(),
  sequenced_at    timestamptz
);
call platform.protect_tenant_table('platform.change_entry');
create unique index change_entry_seq on platform.change_entry (tenant_id, seq) where seq is not null;
create index change_entry_unsequenced on platform.change_entry (tenant_id, xid, id) where seq is null;
grant select, insert on platform.change_entry to crm_app;
grant update (seq, sequenced_at) on platform.change_entry to crm_app;

create table platform.feed_state (
  tenant_id  uuid primary key default platform.current_tenant_id() references platform.tenant (id),
  last_seq   bigint not null default 0
);
call platform.protect_tenant_table('platform.feed_state');
grant select, insert, update on platform.feed_state to crm_app;
grant insert on platform.feed_state to crm_provisioner;

------------------------------------------------------------------------------------------------
-- Audit log (PADR-016, PADR-040, PADR-042): append-only for the application (no UPDATE, no DELETE).
-- IDs and codes only; values that are personal data never go into data.
------------------------------------------------------------------------------------------------
create table platform.audit_log (
  tenant_id       uuid not null default platform.current_tenant_id() references platform.tenant (id),
  id              uuid primary key default uuidv7(),
  at              timestamptz not null default now(),
  actor_type      text not null check (actor_type in ('membership', 'service_client', 'automation', 'assistant', 'system', 'operator')),
  actor_id        uuid,
  action          text not null,
  entity_type     text,
  entity_id       uuid,
  correlation_id  uuid not null,
  data            jsonb not null default '{}'::jsonb
);
call platform.protect_tenant_table('platform.audit_log');
create index audit_log_entity on platform.audit_log (tenant_id, entity_type, entity_id, at);
grant select, insert on platform.audit_log to crm_app;

------------------------------------------------------------------------------------------------
-- Idempotency (PADR-013): stored in the same transaction as the write, kept 24 h.
------------------------------------------------------------------------------------------------
create table platform.idempotency_record (
  tenant_id        uuid not null default platform.current_tenant_id() references platform.tenant (id),
  principal_id     uuid not null,
  key              text not null check (length(key) between 1 and 255),
  request_hash     bytea not null,
  response_status  integer not null,
  response_body    jsonb,
  created_at       timestamptz not null default now(),
  expires_at       timestamptz not null,
  primary key (tenant_id, principal_id, key)
);
call platform.protect_tenant_table('platform.idempotency_record');
grant select, insert, delete on platform.idempotency_record to crm_app;

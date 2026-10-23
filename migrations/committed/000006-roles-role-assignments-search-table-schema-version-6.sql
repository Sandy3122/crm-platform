--! Previous: sha1:8c44e2421167dcff0863153187a99d20c6293790
--! Hash: sha1:7218ac33c3c301964c1ff70454b73ba2565f69e0
--! Message: roles, role assignments, search table, schema version 6

-- Write the migration here. Expand/contract only (PADR-025).

-- S17-11 (PADR-007, 040): roles, role permissions and role assignments. Permissions themselves are code
-- (the permission catalogue in src/platform/policy); a tenant only composes roles from them and assigns a role
-- with a scope (the whole tenant, or one Location). Additive only; the unique constraints added to existing
-- small tables let the new tables point at them with a tenant-safe composite key.
do $migration$
begin
  if to_regclass('iam.role') is not null then
    return;
  end if;

  set local lock_timeout = '5s';
  alter table iam.membership add constraint membership_tenant_id_id_key unique (tenant_id, id);
  alter table iam.service_client add constraint service_client_tenant_id_id_key unique (tenant_id, id);

  create table iam.role (
    tenant_id   uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id          uuid not null default uuidv7(),
    name        text not null check (length(name) between 1 and 100),
    created_at  timestamptz not null default now(),
    primary key (tenant_id, id),
    unique (tenant_id, name)
  );
  call platform.protect_tenant_table('iam.role');
  grant select, insert, update, delete on iam.role to crm_app;

  create table iam.role_permission (
    tenant_id   uuid not null default platform.current_tenant_id() references platform.tenant (id),
    role_id     uuid not null,
    permission  text not null check (permission ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$'),
    primary key (tenant_id, role_id, permission),
    foreign key (tenant_id, role_id) references iam.role (tenant_id, id) on delete cascade
  );
  call platform.protect_tenant_table('iam.role_permission');
  grant select, insert, delete on iam.role_permission to crm_app;

  create table iam.role_assignment (
    tenant_id          uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id                 uuid not null default uuidv7(),
    membership_id      uuid,
    service_client_id  uuid,
    role_id            uuid not null,
    scope_type         text not null check (scope_type in ('tenant', 'location')),
    location_id        uuid,
    expires_at         timestamptz,
    created_at         timestamptz not null default now(),
    primary key (tenant_id, id),
    check ((membership_id is null) <> (service_client_id is null)),
    check ((scope_type = 'location') = (location_id is not null)),
    foreign key (tenant_id, membership_id) references iam.membership (tenant_id, id),
    foreign key (tenant_id, service_client_id) references iam.service_client (tenant_id, id),
    foreign key (tenant_id, role_id) references iam.role (tenant_id, id),
    foreign key (tenant_id, location_id) references platform.location (tenant_id, id)
  );
  create index role_assignment_membership_idx on iam.role_assignment (tenant_id, membership_id)
    where membership_id is not null;
  create index role_assignment_client_idx on iam.role_assignment (tenant_id, service_client_id)
    where service_client_id is not null;
  call platform.protect_tenant_table('iam.role_assignment');
  grant select, insert, delete on iam.role_assignment to crm_app;  -- no UPDATE: extending an assignment goes through a checked helper later
end
$migration$;

-- S17-11 (PADR-053): the search table. One Platform-owned, tenant-scoped table; one row per (record, tier);
-- written by the owning module in the SAME transaction as the record change (no event-built index). Derived
-- data: never exported or restored, rebuilt after restore or migration. Index choice (trigram, GIN) is a later
-- measured task. Held records are excluded at read time via the held flag.
do $migration$
begin
  if to_regclass('platform.search_entry') is not null then
    return;
  end if;

  create table platform.search_entry (
    tenant_id      uuid not null default platform.current_tenant_id() references platform.tenant (id),
    entity_type    text not null check (entity_type ~ '^[a-z][a-z0-9_]{0,63}$'),
    record_id      uuid not null,
    tier           text not null check (tier in ('normal', 'sensitive', 'health')),
    name_keys      text[] not null default '{}',
    trigram_text   text not null default '',
    tsv            tsvector not null default ''::tsvector,
    phone_digits   text,
    phone_reversed text,
    external_refs  text[] not null default '{}',
    location_ids   uuid[] not null default '{}',
    held           boolean not null default false,
    updated_at     timestamptz not null,
    primary key (tenant_id, entity_type, record_id, tier)
  );
  call platform.protect_tenant_table('platform.search_entry');
  grant select, insert, update, delete on platform.search_entry to crm_app;
end
$migration$;

-- Every migration replaces this function with its own number (a test keeps it equal to the latest file).
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 6';

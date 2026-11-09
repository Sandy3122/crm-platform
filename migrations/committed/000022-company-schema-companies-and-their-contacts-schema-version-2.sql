--! Previous: sha1:0534b291bc4d14945e96c42c024bf10a1b1a518e
--! Hash: sha1:c225fba4c067b74beb4754fe1e66d258e92c3cdd
--! Message: company schema: companies and their Contacts; schema version 22

-- Write the migration here. Expand/contract only (PADR-025).

-- M1-10: Company (PADR-014, 017, 030 Stage 04: Company is a core record). New schema "company" and two new tenant
-- tables; no change to existing ones.
--  * company.company: an organization the tenant deals with (an employer, an insurer, a referring clinic). Custom
--    values are JSONB keyed by field definition id, like Contacts. "Delete" is a status, not a deletion (PADR-029):
--    a Company is archived, never removed by the application.
--  * company.company_contact: which Contact belongs to which Company (many to many: a Contact can belong to several
--    Companies), with an optional role code. Links can be removed; erasing or merging a Contact moves or removes them.
-- Guarded so it can run again on a database that already has it (db:watch, then db:commit).
set local lock_timeout = '5s';

do $migration$
begin
  if to_regclass('company.company') is not null then
    return;
  end if;

  create schema if not exists company;

  create table company.company (
    tenant_id      uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id             uuid default uuidv7(),
    name           text not null check (char_length(name) between 1 and 200),
    custom_values  jsonb not null default '{}'::jsonb check (jsonb_typeof(custom_values) = 'object'),
    status         text not null default 'active' check (status in ('active', 'archived')),
    version        integer not null default 1 check (version >= 1),
    created_at     timestamptz not null,
    updated_at     timestamptz not null,
    primary key (tenant_id, id)
  );
  call platform.protect_tenant_table('company.company');
  create index company_name_idx on company.company (tenant_id, lower(name), id);

  create table company.company_contact (
    tenant_id   uuid not null default platform.current_tenant_id() references platform.tenant (id),
    company_id  uuid not null,
    contact_id  uuid not null,
    -- a short code such as "employee", "owner", "billing"; never free text
    role        text check (role ~ '^[a-z][a-z0-9_.:-]{0,63}$'),
    created_at  timestamptz not null,
    primary key (tenant_id, company_id, contact_id),
    -- composite keys: a foreign key check ignores RLS, so a plain id could point into another tenant
    foreign key (tenant_id, company_id) references company.company (tenant_id, id),
    foreign key (tenant_id, contact_id) references contact.contact (tenant_id, id)
  );
  call platform.protect_tenant_table('company.company_contact');
  create index company_contact_contact_idx on company.company_contact (tenant_id, contact_id);
end
$migration$;

-- Repeatable as written (the schema grant is outside the guard on purpose). A Company is changed by commands (name,
-- custom values, status); id, created_at and tenant never. Links can be removed and their role changed.
grant usage on schema company to crm_app;
revoke all on company.company, company.company_contact from crm_app;
grant select, insert on company.company to crm_app;
grant update (name, custom_values, status, version, updated_at) on company.company to crm_app;
grant select, insert, delete on company.company_contact to crm_app;
grant update (role) on company.company_contact to crm_app;

create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 22';

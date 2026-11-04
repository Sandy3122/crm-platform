--! Previous: sha1:4a708cf965866cc06f249bbe5f89a632560b653b
--! Hash: sha1:7b9706d6215d234bc612177995d574c4468425ff
--! Message: custom field definitions and typed index, schema version 14

-- Write the migration here. Expand/contract only (PADR-025).

-- M1-03: custom fields (PADR-004, 036). Two new tenant tables, no change to existing ones.
--  * platform.field_definition: the platform-owned definition of a tenant's custom field. Ids and keys are never
--    reused; "archive" and "purge" are a status, never a delete (no DELETE grant).
--  * platform.field_value_index: derived typed copy of the values, for range filters, sorting and per-tenant unique
--    values. Written in the same transaction as the JSONB on the owning record; rebuilt after a restore, cleared
--    by erasure. The values themselves live as JSONB on the owning module's table (keyed by field id).
-- Guarded so it can run again on a database that already has it (db:watch, then db:commit).
set local lock_timeout = '5s';

do $migration$
begin
  if to_regclass('platform.field_definition') is not null then
    return;
  end if;

  create table platform.field_definition (
    tenant_id       uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id              uuid default uuidv7(),
    entity_type     text not null check (entity_type ~ '^[a-z][a-z0-9_]{0,39}$'),
    key             text not null check (key ~ '^[a-z][a-z0-9_]{0,39}$'),
    label           text not null check (char_length(label) between 1 and 120),
    field_type      text not null check (field_type in ('text', 'number', 'boolean', 'date', 'datetime', 'choice', 'reference')),
    required        boolean not null default false,
    -- choice fields: [{ "id": "...", "label": "...", "retired": false }]; values store the option id, never the label
    options         jsonb not null default '[]'::jsonb check (jsonb_typeof(options) = 'array'),
    validation      jsonb not null default '{}'::jsonb check (jsonb_typeof(validation) = 'object'),
    filterable      boolean not null default false,
    is_unique       boolean not null default false,
    searchable      boolean not null default false,
    classification  text not null default 'normal' check (classification in ('normal', 'sensitive', 'health')),
    erasure_class   text not null default 'delete' check (erasure_class in ('delete', 'keep_for_counts')),
    -- the one visibility permission (PADR-036); the tier rule is checked by the field catalogue
    permission      text not null,
    -- set when an external system owns the value: the CRM refuses writes
    external_owner  text,
    status          text not null default 'active' check (status in ('active', 'archived', 'purged')),
    version         integer not null default 1 check (version >= 1),
    created_at      timestamptz not null,
    updated_at      timestamptz not null,
    primary key (tenant_id, id),
    -- keys are never reused, so archived and purged definitions keep theirs
    unique (tenant_id, entity_type, key),
    -- free text can never be kept for counts (PADR-029); uniqueness only for scalar types
    check (not (erasure_class = 'keep_for_counts' and field_type in ('text', 'number', 'date', 'datetime', 'reference'))),
    check (not (is_unique and field_type in ('boolean', 'choice'))),
    check (not (searchable and field_type <> 'text'))
  );
  call platform.protect_tenant_table('platform.field_definition');

  create table platform.field_value_index (
    tenant_id     uuid not null default platform.current_tenant_id() references platform.tenant (id),
    entity_type   text not null,
    record_id     uuid not null,
    field_id      uuid not null,
    value_text    text,
    value_number  numeric,
    value_bool    boolean,
    value_date    date,
    value_ts      timestamptz,
    -- set only for a unique field: sha256 of "<field id>=<canonical value>"; one row per tenant may hold a given key
    unique_key    text,
    updated_at    timestamptz not null,
    primary key (tenant_id, entity_type, record_id, field_id),
    -- composite key: a foreign key check ignores RLS, so a plain id could point into another tenant
    foreign key (tenant_id, field_id) references platform.field_definition (tenant_id, id),
    check (num_nonnulls(value_text, value_number, value_bool, value_date, value_ts) = 1)
  );
  call platform.protect_tenant_table('platform.field_value_index');
  create unique index field_value_index_unique_idx on platform.field_value_index (tenant_id, unique_key)
    where unique_key is not null;
  create index field_value_index_text_idx on platform.field_value_index (tenant_id, field_id, value_text)
    where value_text is not null;
  create index field_value_index_number_idx on platform.field_value_index (tenant_id, field_id, value_number)
    where value_number is not null;
  create index field_value_index_date_idx on platform.field_value_index (tenant_id, field_id, value_date)
    where value_date is not null;
  create index field_value_index_ts_idx on platform.field_value_index (tenant_id, field_id, value_ts)
    where value_ts is not null;
  create index field_value_index_record_idx on platform.field_value_index (tenant_id, entity_type, record_id);
end
$migration$;

-- Definitions: id, key, entity type and type can never be rewritten; no delete (archive and purge are a status).
-- The index is derived data: the app may insert, update and delete it (erasure and rebuild). Repeatable as written.
revoke all on platform.field_definition from crm_app;
grant select, insert on platform.field_definition to crm_app;
-- classification, permission, uniqueness, erasure class and the external owner are fixed at creation: changing who
-- may see a field needs a reviewed path (and an audit row), added when a task needs it.
grant update (label, required, options, validation, filterable, searchable, status, version, updated_at)
  on platform.field_definition to crm_app;
grant select, insert, update, delete on platform.field_value_index to crm_app;

create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 14';

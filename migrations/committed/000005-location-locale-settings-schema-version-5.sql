--! Previous: sha1:8509f5a55b997ff0de9d401af51dd9b17bfe190b
--! Hash: sha1:8c44e2421167dcff0863153187a99d20c6293790
--! Message: location locale settings, schema version 5

-- Write the migration here. Expand/contract only (PADR-025).

-- S17-10 (PADR-060): per-Location locale settings. The country pack (code, not a table) only supplies the
-- starting values; the tenant owns and edits what is stored here. Time zone and phone country stay on
-- platform.location. Additive only: one unique constraint on a small table and one new table.
-- The block makes the file safe to run again (graphile-migrate watch re-runs current.sql).
do $migration$
begin
  if to_regclass('platform.location_locale') is not null then
    return;
  end if;

  alter table platform.location add constraint location_tenant_id_id_key unique (tenant_id, id);

  create table platform.location_locale (
    tenant_id     uuid not null default platform.current_tenant_id() references platform.tenant (id),
    location_id   uuid not null,
    pack_code     text not null check (pack_code ~ '^[A-Z]{2}$'),  -- the pack the values were seeded from
    pack_version  text not null,
    settings      jsonb not null check (jsonb_typeof(settings) = 'object'),
    updated_at    timestamptz not null,                            -- from the platform clock, not now()
    primary key (tenant_id, location_id),
    foreign key (tenant_id, location_id) references platform.location (tenant_id, id)
  );
  call platform.protect_tenant_table('platform.location_locale');
  grant select, insert, update on platform.location_locale to crm_app;
  grant insert on platform.location_locale to crm_provisioner;

end
$migration$;

-- Every migration replaces this function with its own number (a test keeps it equal to the latest file).
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 5';

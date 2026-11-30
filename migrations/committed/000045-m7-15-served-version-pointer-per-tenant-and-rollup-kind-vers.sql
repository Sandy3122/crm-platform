--! Previous: sha1:c73b18350b45c691df8fda3ae6d235c61ec90a43
--! Hash: sha1:af806d930960d01697f8c88adfaa5dba9c553484
--! Message: M7-15: served version pointer per tenant and rollup kind (version switch)

-- M7-15 (PADR-052; A6 gap d): which definition version of each rollup kind a tenant's reports are served from.
-- Expand only: one NEW table. Nothing existing is touched, so an older build keeps working (it never reads this table and keeps
-- reading its own version's rows).
set local lock_timeout = '5s';

-- A pointer per tenant and kind. A full rebuild under a higher definition version moves it in the same transaction that ends
-- the rebuild; until then readers keep the old version's rows. No backfill here: a migration runs as crm_owner under FORCE
-- row level security and cannot see tenant rows. A missing pointer is read in code as "the highest version that has rows, or
-- the code's version when there are none", and the first write under a higher version records the pointer first.
create table platform.rollup_served (
  tenant_id      uuid not null default platform.current_tenant_id() references platform.tenant (id),
  kind           text not null check (kind ~ '^[a-z][a-z0-9_.]{0,63}$'),
  served_version integer not null check (served_version >= 1),
  switched_at    timestamptz not null,
  primary key (tenant_id, kind)
);
call platform.protect_tenant_table('platform.rollup_served');
grant select, insert, update on platform.rollup_served to crm_app;

create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 45';

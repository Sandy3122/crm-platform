--! Previous: sha1:c5c7ab3126d1f13cff538db1024811c2c983a0f2
--! Hash: sha1:03445b81a06e75ea6c67b8d38c6e99b831e78e1a
--! Message: M11-12: restore marker on the tenant; location key (tenant_id, id)

-- Write the migration here. Expand/contract only (PADR-025).

-- platform.tenant is read on every request: give up loudly rather than queue behind a long transaction.
set local lock_timeout = '5s';

-- M11-12 (PADR-021, PADR-030): the restore marker. Expand only, re-runnable: two nullable columns and a column grant;
-- an older release never reads them.
--
-- 1. platform.tenant.last_restore_at: when the restore tool (tools/ops/restore-tenant.ts) last finished loading an
--    export into this tenant (a restore into itself or a move into it). Null when never restored.
-- 2. platform.tenant.last_restore_export: the export id that load came from (an id only).
-- Written only by the provisioning role (the restore tool's marker step, one audit row `tenant.restored` with ids and
-- counts in the same transaction). The tenant_lifecycle_guard trigger (000067) still fires only on updates of state and
-- mode: writing these columns changes neither, and the restrictive provisioner_lifecycle policy still bounds the row.
-- crm_app and the dispatcher get nothing new.
alter table platform.tenant add column if not exists last_restore_at timestamptz;
alter table platform.tenant add column if not exists last_restore_export uuid;
comment on column platform.tenant.last_restore_at is
  'M11-12/PADR-021: when the restore tool last loaded an export into this tenant; null when never restored.';
comment on column platform.tenant.last_restore_export is
  'M11-12/PADR-021: the export id the last restore loaded (an id only).';

grant update (last_restore_at, last_restore_export) on platform.tenant to crm_provisioner;

-- 3. platform.location's primary key becomes (tenant_id, id), like every other tenant table's. It was the id alone
--    (000001), so a move into a new tenant of the same database could not keep the source's Location ids (PADR-030:
--    stable UUIDs; the moved Contacts name them). Nothing references platform.location (id) alone: every foreign key
--    names (tenant_id, id) through location_tenant_id_id_key (000005), which stays. Re-runnable: only while the primary
--    key is still the id alone. The table is small (a few rows per tenant); the lock is short and bounded above.
do $migration$
begin
  if exists (
    select 1 from pg_constraint c
     where c.conrelid = 'platform.location'::regclass and c.contype = 'p'
       and c.conkey = array[(select attnum from pg_attribute
                              where attrelid = 'platform.location'::regclass and attname = 'id')]::int2[]
  ) then
    alter table platform.location drop constraint location_pkey;
    alter table platform.location add constraint location_pkey primary key (tenant_id, id);
  end if;
end
$migration$;

-- M11-12: the schema this migration leaves behind, the next after 000068 (M11-11). SUPPORTED_SCHEMA {min: 69,
-- latest: 69}: the restore tool writes platform.tenant.last_restore_at, which schema 68 does not have (42703 on 68).
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 69';

-- Write the migration here. Expand/contract only (PADR-025).

-- M12-02f (PADR-042, PADR-031): people erased in the old clinic stay erased in the new one. A move copies the fingerprints of erased
-- numbers and addresses into the new tenant. The key of a fingerprint is derived from the tenant id, so a copied row matches only
-- under the key of the tenant that made it: `key_owner` says which one. Empty = the tenant's own key, as for every row until now.
--  * No default: `current_tenant_id()` would be worked out once, by this migration, for all old rows. Old code goes on inserting.
--  * No foreign key to platform.tenant: the id belongs to another tenant, and a foreign key check ignores row level security. It
--    is only the input of a key, never followed to a row, and it stays good after the old tenant is deleted.
--  * The primary key stays (tenant_id, kind, key_version, fingerprint): two keys do not give the same 256-bit value.
--  * Row level security, the policy and the grants stay: crm_app may select and insert the whole table (000018), never update or
--    delete, and crm_deleter removes the rows with the tenant.
-- Expand only and re-runnable. The column is empty, so the check reads the table once and finds nothing; the table is small (one
-- row per erased number), and nothing is deployed yet, so the index is built non-concurrently (the rule in 000043).
set local lock_timeout = '5s';

alter table platform.erasure_fingerprint add column if not exists key_owner uuid;

do $migration$
begin
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'platform.erasure_fingerprint'::regclass and conname = 'erasure_fingerprint_key_owner_check'
  ) then
    -- one way to write "own": empty
    alter table platform.erasure_fingerprint
      add constraint erasure_fingerprint_key_owner_check check (key_owner <> tenant_id);
  end if;
end
$migration$;

-- which other keys a tenant holds rows of: one index step per key (src/platform/retention/index.ts)
create index if not exists erasure_fingerprint_key_owner_idx on platform.erasure_fingerprint (tenant_id, key_owner)
  where key_owner is not null;

-- SUPPORTED_SCHEMA {min: 81, latest: 81}: every look-up of an erased value reads the column.
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 81';

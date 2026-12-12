--! Previous: sha1:d04384e4c9ff76a76fefeba209e42d70e23aed23
--! Hash: sha1:b14acc35cd6aa1c78eb65ebbf0d3f76cfe20f2bb
--! Message: M10-03: allowed operator access locations

-- Write the migration here. Expand/contract only (PADR-025).

-- M10-03 (PADR-023): allowed operator access locations. Expand only: one nullable column on
-- iam.operator_access_request and one new small tenant table; an older release ignores both and keeps running.
--
-- A "location" here is a SELF-DECLARED, UNVERIFIED label the operator types when asking for access (for example `ae`
-- or `remote_apac`). It is a policy label, not a network control: a dishonest operator can type anything. Nothing in
-- this migration (or the code that reads it) treats it as verified.

-- 1. iam.operator_access_request.requested_location: the label the operator declared, or null when none was given.
--    Existing rows keep null (no backfill: the allow-list below is empty, so off, by default). The same short-code
--    shape as reason_code, so a name, an e-mail address or free text cannot pass as a location. lock_timeout is local
--    to this transaction: if the ALTER ever queued behind a long transaction it gives up loudly instead of blocking.
do $m1003_location_col$
begin
  set local lock_timeout = '5s';
  if not exists (select 1 from pg_attribute where attrelid = 'iam.operator_access_request'::regclass
                  and attname = 'requested_location' and not attisdropped) then
    alter table iam.operator_access_request
      add column requested_location text
        constraint operator_access_request_requested_location_check
        check (requested_location is null or requested_location ~ '^[a-z][a-z0-9_]{0,63}$');
    comment on column iam.operator_access_request.requested_location is
      'M10-03: the location label the operator SELF-DECLARED when asking (unverified, not a network control); null when none was given';
  end if;
end
$m1003_location_col$;

-- 2. platform.tenant_operator_access_location: the tenant's optional allow-list of location labels. An empty list
--    means unrestricted (off by default), as with the IP allow-list. Tenant-wide. Each label is validated by
--    `src/platform/security/operator-access-location.ts` before it is inserted (field codes, at most 20 entries); the
--    CHECK below is the second net. No UPDATE: an entry is added or removed, never edited.
do $m1003_location_table$
begin
  -- re-runnable: graphile-migrate applies current.sql again on every watch
  if to_regclass('platform.tenant_operator_access_location') is not null then return; end if;

  create table platform.tenant_operator_access_location (
    tenant_id  uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id         uuid not null default uuidv7(),
    -- a short lower-case code (`ae`, `remote_apac`); never a name, an address or free text
    label      text not null check (label ~ '^[a-z][a-z0-9_]{0,63}$'),
    created_at timestamptz not null default now(),
    primary key (tenant_id, id),
    unique (tenant_id, label)
  );
  comment on table platform.tenant_operator_access_location is
    'M10-03: labels an operator may SELF-DECLARE when asking for access (unverified policy labels, not a network control); empty = unrestricted';
  call platform.protect_tenant_table('platform.tenant_operator_access_location');
  grant select, insert, delete on platform.tenant_operator_access_location to crm_app;
end
$m1003_location_table$;

-- M10-03: the schema this migration leaves behind, the next after 000056. Its own statement, outside the guarded
-- blocks above. SUPPORTED_SCHEMA {min: 57, latest: 57}: requestOperatorAccess reads the new table and writes the new
-- column, so this build fails on schema 56.
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 57';

--! Previous: sha1:1ba3bbfc61100d9e456b6d82bad656f830a0d79e
--! Hash: sha1:21180a61640e6c07064aa4e201c0fefee70370a9
--! Message: M9-07/08/09: tenant IP allow-list table, schema 50, delete grant

-- Write the migration here. Expand/contract only (PADR-025).

set local lock_timeout = '5s';

-- ---------------------------------------------------------------------------------------------------------------
-- M9-07: the tenant's IP allow-list (PADR-017, owner decision 5). Expand only: one new table, nothing else changes,
-- so an older release ignores it and keeps running.
--
-- Tenant-wide, not per Location. An empty list means unrestricted (opt-in). Enforcement (authenticated API requests
-- only, never health checks or webhooks) comes in a later task and reads this table.
-- Each CIDR is validated by `src/platform/security/ip-allowlist.ts` before it is inserted (field-level errors); the
-- native `cidr` type is the second net: it refuses a malformed block or one with host bits set, and stores one
-- canonical value, so the unique key below also catches the same block written two ways.
-- ---------------------------------------------------------------------------------------------------------------
do $m907allow$
begin
  -- re-runnable: graphile-migrate applies current.sql again on every watch
  if to_regclass('platform.tenant_ip_allowlist') is not null then return; end if;

  create table platform.tenant_ip_allowlist (
    tenant_id  uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id         uuid not null default uuidv7(),
    -- an IPv4 or IPv6 block such as 192.0.2.0/24; never a person, never a hostname
    cidr       cidr not null,
    -- what the admin calls it ("Head office"); optional, never blank
    label      text check (length(btrim(label)) between 1 and 100),
    created_at timestamptz not null default now(),
    primary key (tenant_id, id),
    unique (tenant_id, cidr)
  );
  call platform.protect_tenant_table('platform.tenant_ip_allowlist');
  -- select and insert here; delete is granted below (M9-09)
  grant select, insert on platform.tenant_ip_allowlist to crm_app;
end
$m907allow$;

-- M9-07: the schema this migration leaves behind, the next after 000049. Its own statement, outside the guarded
-- block above (that block returns early on a re-apply). Since M9-08 the IP allow-list gate reads the new table on
-- every authenticated request, so this build needs schema 50: SUPPORTED_SCHEMA {min: 50, latest: 50}.
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 50';

-- M9-09: the allow-list management screen removes entries (DELETE /v1/security/ip-allowlist/{id}). Its own statement,
-- outside the guarded block above, so it also reaches a database where M9-07 already ran; a grant is safe to re-run.
-- A grant only, no change of shape, so the schema version stays 50.
grant delete on platform.tenant_ip_allowlist to crm_app;

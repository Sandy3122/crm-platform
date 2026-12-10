-- Write the migration here. Expand/contract only (PADR-025).

-- ---------------------------------------------------------------------------------------------------------------
-- M9-07: the tenant's IP allow-list (PADR-017, owner decision 5). Expand only: one new table, nothing else changes,
-- so an older release ignores it and keeps running.
--
-- Tenant-wide, not per Location. An empty list means unrestricted (opt-in). Enforcement (authenticated API requests
-- only, never health checks or webhooks) comes in a later task and reads this table.
-- Each CIDR is validated and written in its canonical form by `src/platform/security/ip-allowlist.ts` before it is
-- inserted, so the unique key below also catches the same block written two ways.
-- ---------------------------------------------------------------------------------------------------------------
do $m907allow$
begin
  -- re-runnable: graphile-migrate applies current.sql again on every watch
  if to_regclass('platform.tenant_ip_allowlist') is not null then return; end if;

  create table platform.tenant_ip_allowlist (
    tenant_id  uuid not null default platform.current_tenant_id() references platform.tenant (id),
    -- an IPv4 or IPv6 block such as 192.0.2.0/24, in canonical form; never a person, never a hostname
    cidr       text not null,
    -- what the admin calls it ("Head office"); optional
    label      text check (length(label) between 1 and 100),
    created_at timestamptz not null default now(),
    primary key (tenant_id, cidr)
  );
  call platform.protect_tenant_table('platform.tenant_ip_allowlist');
  -- select and insert only for now: removing an entry arrives with the settings route that needs it (a grant the
  -- code does not use can only let a bug through)
  grant select, insert on platform.tenant_ip_allowlist to crm_app;
end
$m907allow$;

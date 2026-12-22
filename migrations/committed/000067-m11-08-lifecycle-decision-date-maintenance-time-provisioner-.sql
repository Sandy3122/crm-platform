--! Previous: sha1:826e3a97d4551160f4087f0a81feb38dca051835
--! Hash: sha1:ec3a3b5f4f257a468de55399482ad197724b0552
--! Message: M11-08 lifecycle: decision date, maintenance time, provisioner lifecycle policy and guard

-- Write the migration here. Expand/contract only (PADR-025).

-- M11-08 (PADR-031, PADR-021, PADR-098): the lifecycle commands (suspend, reactivate, extend, start and end
-- maintenance). Expand only, re-runnable: two nullable columns, one restrictive policy replacing provisioner_activate,
-- a transition guard for the provisioning role, column grants. An older release never reads the new columns.
--
-- 1. platform.tenant.decision_due_on: the day a person must decide about a suspended tenant (suspended_at + 30 days;
--    extend moves it). Null when not suspended. Nothing changes state by itself on that day (PADR-031).
-- 2. platform.tenant.maintenance_since: when the current maintenance began; null when mode is normal.
-- 3. provisioner_lifecycle (restrictive, crm_provisioner, UPDATE) replaces provisioner_activate: the provisioning role
--    may update its own tenant row only while it is provisioning, active or suspended, and only into active or
--    suspended. A policy sees the old row (USING) and the new row (WITH CHECK) apart, so it cannot pair them; the
--    guard trigger below pairs them for the provisioning role: provisioning -> active, active <-> suspended (mode
--    normal, and only with a clinic phone), active normal <-> active maintenance, or no state or mode change (extend,
--    clinic phone). Offboarding and deletion are M11-14's own transitions (its migration replaces the guard). Other
--    roles are not affected: crm_app has no UPDATE on platform.tenant at all.
-- platform.tenant is read on every request: give up loudly rather than queue behind a long transaction.
set local lock_timeout = '5s';

alter table platform.tenant add column if not exists decision_due_on date;
alter table platform.tenant add column if not exists maintenance_since timestamptz;
comment on column platform.tenant.decision_due_on is
  'M11-08/PADR-031: the day a person decides about a suspended tenant (suspended_at + 30 days, extend moves it); null when not suspended.';
comment on column platform.tenant.maintenance_since is
  'M11-08/PADR-021: when the current maintenance began; null when mode is normal.';

drop policy if exists provisioner_activate on platform.tenant;
drop policy if exists provisioner_lifecycle on platform.tenant;
create policy provisioner_lifecycle on platform.tenant as restrictive for update to crm_provisioner
  using (id = platform.current_tenant_id() and state in ('provisioning', 'active', 'suspended'))
  with check (state in ('active', 'suspended'));

create or replace function platform.tenant_lifecycle_guard() returns trigger
  language plpgsql
  set search_path = pg_catalog
as $$
begin
  -- only the provisioning role's writes are lifecycle commands (the policy above bounds that role too). Membership,
  -- not a name compare, so a role acting as crm_provisioner is held to the same pairs. Other roles: crm_app has no
  -- UPDATE on platform.tenant at all, and the owner's migrations are not lifecycle commands. A superuser counts as a
  -- member of every role, so it is let through explicitly (bootstrap and test fixtures, never the application).
  if not pg_has_role(current_user, 'crm_provisioner', 'member') or current_setting('is_superuser') = 'on' then
    return new;
  end if;
  -- a suspension needs the clinic phone the holding reply names (PADR-031 recorded change), checked again here in the
  -- suspending transaction itself, so a phone cleared after the command's first check still refuses
  if new.state = 'suspended' and old.state is distinct from 'suspended' and new.clinic_phone is null then
    raise exception 'a tenant cannot be suspended without a clinic phone'
      using errcode = '23514', constraint = 'tenant_clinic_phone_required';
  end if;
  if new.state = old.state and new.mode = old.mode then
    return new;
  end if;
  if new.mode = old.mode and new.mode = 'normal' and (
       (old.state = 'provisioning' and new.state = 'active')
    or (old.state = 'active' and new.state = 'suspended')
    or (old.state = 'suspended' and new.state = 'active')) then
    return new;
  end if;
  if new.state = old.state and new.state = 'active' and (
       (old.mode = 'normal' and new.mode = 'maintenance')
    or (old.mode = 'maintenance' and new.mode = 'normal')) then
    return new;
  end if;
  raise exception 'illegal tenant lifecycle transition' using errcode = '23514';
end
$$;
revoke all on function platform.tenant_lifecycle_guard() from public;
drop trigger if exists tenant_lifecycle_guard on platform.tenant;
create trigger tenant_lifecycle_guard before update of state, mode on platform.tenant
  for each row execute function platform.tenant_lifecycle_guard();

-- the provisioning role reads the lifecycle columns it compares (never tenant data) and writes them
grant select (mode, decision_due_on) on platform.tenant to crm_provisioner;
grant update (mode, decision_due_on, maintenance_since) on platform.tenant to crm_provisioner;

-- M11-08: the schema this migration leaves behind, the next after 000066. SUPPORTED_SCHEMA {min: 67, latest: 67}: the
-- lifecycle commands and the decision-due list read and write platform.tenant.decision_due_on, which schema 66 does not
-- have (42703 on 66).
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 67';

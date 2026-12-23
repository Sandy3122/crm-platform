--! Previous: sha1:5b585c9ac1f3c1ec7955839e436f4191dd2d7b78
--! Hash: sha1:1ea741d46537bc3733fc6efe0171476c1250ec98
--! Message: M12-19 a sandbox tenant for a partner

-- Write the migration here. Expand/contract only (PADR-025).

-- M12-19: a sandbox tenant for a partner (PADR-044, 060). Expand only.
--  * platform.tenant.kind: standard (a clinic) or sandbox (made-up data). Every row of today is standard: a constant default, so
--    the table is not rewritten. The insert may choose it (only ops:create-sandbox does); no role holds UPDATE on it.
--  * tenant_kind_frozen refuses a change for every role, a superuser too, as long as triggers are enabled. The owner of the table
--    or a superuser can switch triggers off, and then nothing holds the kind.
--  * refuse_in_sandbox: no WhatsApp, Meta or Unite connection, no request for one and no inbound route can be stored in a
--    sandbox, whatever the code does. The requests are in the list because the worker calls the provider before it writes the
--    connection. This is the second layer; the first is src/platform/tenancy/outside.ts.
--  * tenant_insert_guard does not change: a sandbox too starts in state provisioning. crm_dispatcher cannot read kind.
--  * Rolling deployment: an older build does not know the column. It makes standard tenants only, and the triggers hold it too.
-- platform.tenant is read on every request and every claim, so it is locked last and in as few steps as possible: nothing waits for
-- the other tables while it is held. Give up loudly rather than queue.
set local lock_timeout = '5s';

-- The bodies name platform.tenant.kind, which is added below: PL/pgSQL looks a column up when the function runs, and all of this is one
-- transaction. refuse_in_sandbox runs as the role that writes (crm_app or crm_connector); row level security shows it only the row
-- of the tenant in its context. A row it cannot see is another tenant's: refused as the policy would, never as "a sandbox".
create or replace function platform.refuse_in_sandbox() returns trigger
  language plpgsql set search_path = pg_catalog as $$
declare
  k text := (select t.kind from platform.tenant t where t.id = new.tenant_id);
begin
  if k is null then
    raise exception 'new row violates row-level security: its tenant is not the tenant of the transaction'
      using errcode = '42501';
  end if;
  if k <> 'standard' then
    raise exception 'a sandbox has no outside connection'
      using errcode = '23514', constraint = 'sandbox_no_outside';
  end if;
  return new;
end $$;
revoke all on function platform.refuse_in_sandbox() from public;
create or replace trigger refuse_in_sandbox before insert or update of tenant_id on inbound.whatsapp_connection
  for each row execute function platform.refuse_in_sandbox();
create or replace trigger refuse_in_sandbox before insert or update of tenant_id on inbound.meta_page_connection
  for each row execute function platform.refuse_in_sandbox();
create or replace trigger refuse_in_sandbox before insert or update of tenant_id on platform.unite_connection
  for each row execute function platform.refuse_in_sandbox();
create or replace trigger refuse_in_sandbox before insert or update of tenant_id on inbound.route
  for each row execute function platform.refuse_in_sandbox();
create or replace trigger refuse_in_sandbox before insert or update of tenant_id on inbound.connection_request
  for each row execute function platform.refuse_in_sandbox();
create or replace trigger refuse_in_sandbox before insert or update of tenant_id on inbound.meta_page_request
  for each row execute function platform.refuse_in_sandbox();

create or replace function platform.tenant_kind_frozen() returns trigger
  language plpgsql set search_path = pg_catalog as $$
begin
  if new.kind is distinct from old.kind then
    raise exception 'the kind of a tenant never changes'
      using errcode = '23514', constraint = 'tenant_kind_frozen';
  end if;
  return new;
end $$;
revoke all on function platform.tenant_kind_frozen() from public;

-- SUPPORTED_SCHEMA {min: 78, latest: 78}: connecting, sending and moving read kind, which schema 77 does not have (42703).
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 78';

-- last: platform.tenant
alter table platform.tenant
  add column if not exists kind text not null default 'standard',
  drop constraint if exists tenant_kind,
  add constraint tenant_kind check (kind in ('standard', 'sandbox'));
-- its own trigger, on every update: tenant_lifecycle_guard lets the owner and a superuser through, this one does not
create or replace trigger tenant_kind_frozen before update on platform.tenant
  for each row execute function platform.tenant_kind_frozen();
comment on column platform.tenant.kind is
  'M12-19: standard (a clinic) or sandbox (made-up data for a partner). Set by the insert, never changed.';
-- crm_app already reads the whole row (000001). crm_dispatcher gets nothing. No role gets UPDATE.
grant select (kind) on platform.tenant to crm_provisioner;   -- the move check and the repeated command
grant select (id, kind) on platform.tenant to crm_connector; -- refuse_in_sandbox, for the rows this role writes

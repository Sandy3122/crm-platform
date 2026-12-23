-- Write the migration here. Expand/contract only (PADR-025).

-- M12-19: a sandbox tenant for a partner (PADR-044, 060). Expand only.
--  * platform.tenant.kind: standard (a clinic) or sandbox (made-up data). Every row of today is standard: a constant default, so
--    the table is not rewritten. The insert may choose it (only ops:create-sandbox does); no role holds UPDATE on it, and its
--    own trigger refuses a change for everybody, the owner and a superuser too, which tenant_lifecycle_guard lets through.
--  * refuse_in_sandbox: no WhatsApp, Meta or Unite connection and no inbound route can be stored in a sandbox, whatever the
--    code does. It is the second layer; the first is src/platform/tenancy/outside.ts. A row that cannot be read is refused.
--  * tenant_insert_guard does not change: a sandbox too starts in state provisioning. crm_dispatcher cannot read kind.
--  * Rolling deployment: an older build does not know the column. It makes standard tenants only, and the triggers hold it too.
-- platform.tenant is read on every request and every claim: give up loudly rather than queue.
set local lock_timeout = '5s';

alter table platform.tenant add column if not exists kind text not null default 'standard';
alter table platform.tenant drop constraint if exists tenant_kind;
alter table platform.tenant add constraint tenant_kind check (kind in ('standard', 'sandbox'));
comment on column platform.tenant.kind is
  'M12-19: standard (a clinic) or sandbox (made-up data for a partner). Set by the insert, never changed.';
grant select (kind) on platform.tenant to crm_provisioner;   -- the move check and the repeated command
-- crm_app already reads the whole row (000001). crm_dispatcher gets nothing. No role gets UPDATE.

-- its own trigger, on every update: tenant_lifecycle_guard lets the owner and a superuser through, this one does not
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
create or replace trigger tenant_kind_frozen before update on platform.tenant
  for each row execute function platform.tenant_kind_frozen();

-- the second layer: no outside connection in a sandbox
-- refuse_in_sandbox runs as the role that writes: crm_connector for all but Unite, which crm_app writes. Row level security
-- (tenant_self) shows it only the row of the tenant in its context
grant select (id, kind) on platform.tenant to crm_connector;
create or replace function platform.refuse_in_sandbox() returns trigger
  language plpgsql set search_path = pg_catalog as $$
begin
  if (select t.kind from platform.tenant t where t.id = new.tenant_id) is distinct from 'standard' then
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

-- SUPPORTED_SCHEMA {min: 78, latest: 78}: connecting, sending and moving read kind, which schema 77 does not have (42703).
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 78';

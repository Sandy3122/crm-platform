-- Write the migration here. Expand/contract only (PADR-025).

-- M12-08 (PADR-019, 021): a tenant row is only ever inserted in state 'provisioning'.
--  * provisioner_create said "with check (true)" (000001). It now asks for the first state.
--  * The policy alone does not hold it: permissive policies are OR-ed, and tenant_self (000001, no WITH CHECK, so its USING
--    is also the insert check) accepts any row whose id is the context's tenant, which is how withProvisioner inserts. So
--    tenant_insert_guard, the body of 000073 with one rule more, refuses another state for every writer.
--  * No row changes. The one insert in the code (src/platform/tenancy/index.ts) names no state and takes the default
--    'provisioning', in this release and in older ones, so a rolling deployment is not affected.
-- platform.tenant is read on every request and every claim: give up loudly rather than queue.
set local lock_timeout = '5s';

alter policy provisioner_create on platform.tenant with check (state = 'provisioning');

create or replace function platform.tenant_insert_guard() returns trigger
  language plpgsql
  set search_path = pg_catalog
as $$
begin
  -- M12-08
  if new.state is distinct from 'provisioning' then
    raise exception 'a new tenant starts in state provisioning'
      using errcode = '23514', constraint = 'tenant_first_state';
  end if;
  if new.moved_out_at is not null or new.moved_to is not null or new.moved_target_changes is not null
     or new.move_source is not null or new.move_loaded_at is not null or new.mode_changes <> 0 then
    raise exception 'a new tenant carries no mark of a move' using errcode = '23514', constraint = 'tenant_moved_out';
  end if;
  return new;
end
$$;
revoke all on function platform.tenant_insert_guard() from public;

create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 76';

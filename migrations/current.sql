-- M12-02a: a moved clinic can only live in one place (PADR-021, PADR-031, PADR-058 D). Expand/contract only (PADR-025).
--  * platform.tenant.moved_out_at and moved_to: set on the source of a move before anything is written in the target, and
--    on the target of a cancelled move. A marked tenant can only be offboarded: it is never reopened, suspended or
--    reactivated, so its reminders and the target's can never both be sent.
--  * tenant_lifecycle_guard: the body of 000071 with the mark's rules (three places, each named M12-02a). The policy
--    provisioner_lifecycle does not change.
--  * No foreign key on moved_to: tenant rows are never deleted, and the tool checks the target before it writes the mark.
-- platform.tenant is read on every request and every claim: give up loudly rather than queue.
set local lock_timeout = '5s';

alter table platform.tenant
  add column if not exists moved_out_at timestamptz,
  add column if not exists moved_to uuid;
-- every row holds two nulls here, so the check validates at once (one row per tenant)
alter table platform.tenant drop constraint if exists tenant_moved_shape;
alter table platform.tenant add constraint tenant_moved_shape
  check ((moved_out_at is null) = (moved_to is null) and moved_to is distinct from id);
comment on column platform.tenant.moved_out_at is
  'M12-02a: when the records of this tenant were moved to another tenant (or the move into it was cancelled). It can then only be offboarded. Null when not moved.';
comment on column platform.tenant.moved_to is
  'M12-02a: the tenant that holds the clinic now (an id only). Set and cleared together with moved_out_at.';
-- maintenance_since was only written so far; cancelling a move compares it with the mark
grant select (moved_out_at, moved_to, maintenance_since) on platform.tenant to crm_provisioner;
grant update (moved_out_at, moved_to) on platform.tenant to crm_provisioner;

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
  -- M11-14: the offboarding steps advance one at a time and never go back or restart
  if new.offboarding_step is distinct from old.offboarding_step then
    if new.offboarding_step is null
       or coalesce(old.offboarding_step, 0) + 1 <> new.offboarding_step then
      raise exception 'offboarding steps advance one at a time' using errcode = '23514';
    end if;
    -- step 1 (the verified request) is recorded while the tenant is still active or suspended, in normal mode; a tenant
    -- moved out (M12-02a) cannot leave maintenance, so its step 1 is recorded there
    if new.offboarding_step = 1 and not (new.state = old.state and old.state in ('active', 'suspended')
                                         and new.mode = old.mode
                                         and (old.mode = 'normal' or old.moved_out_at is not null)) then
      raise exception 'illegal tenant lifecycle transition' using errcode = '23514';
    end if;
    -- steps 3, 4 and 5 only while offboarding; step 4 carries the confirmed checksum and the end of the wait
    if new.offboarding_step >= 3 and not (old.state = 'offboarding' and new.state = 'offboarding') then
      raise exception 'illegal tenant lifecycle transition' using errcode = '23514';
    end if;
    if new.offboarding_step = 4
       and (new.offboarding_receipt_sha256 is null or new.offboarding_wait_until is null) then
      raise exception 'illegal tenant lifecycle transition' using errcode = '23514';
    end if;
    -- step 2 is the freeze itself: recorded only together with the move into offboarding
    if new.offboarding_step = 2 and not (old.state in ('active', 'suspended') and new.state = 'offboarding') then
      raise exception 'illegal tenant lifecycle transition' using errcode = '23514';
    end if;
  end if;
  -- each record column changes only with its own step, and never again after it: the ticket and request time with
  -- step 1; the export with step 3 (again at step 3 when the export failed and is queued anew); the checksum and the end
  -- of the wait with step 4 (so the wait cannot be shortened, nor the receipt swapped, later); deleted_at with the
  -- tombstone
  if (new.offboarding_ticket is distinct from old.offboarding_ticket
      or new.offboarding_requested_at is distinct from old.offboarding_requested_at)
     and not (old.offboarding_step is null and new.offboarding_step = 1) then
    raise exception 'illegal tenant lifecycle transition' using errcode = '23514';
  end if;
  if new.offboarding_export_id is distinct from old.offboarding_export_id
     and not (old.offboarding_step in (2, 3) and new.offboarding_step = 3 and new.offboarding_export_id is not null) then
    raise exception 'illegal tenant lifecycle transition' using errcode = '23514';
  end if;
  if (new.offboarding_receipt_sha256 is distinct from old.offboarding_receipt_sha256
      or new.offboarding_wait_until is distinct from old.offboarding_wait_until)
     and not (old.offboarding_step = 3 and new.offboarding_step = 4) then
    raise exception 'illegal tenant lifecycle transition' using errcode = '23514';
  end if;
  if new.deleted_at is distinct from old.deleted_at
     and not (old.state = 'offboarding' and new.state = 'deleted' and new.deleted_at is not null) then
    raise exception 'illegal tenant lifecycle transition' using errcode = '23514';
  end if;
  -- a suspension needs the clinic phone the holding reply names (PADR-031 recorded change), checked again here in the
  -- suspending transaction itself, so a phone cleared after the command's first check still refuses
  if new.state = 'suspended' and old.state is distinct from 'suspended' and new.clinic_phone is null then
    raise exception 'a tenant cannot be suspended without a clinic phone'
      using errcode = '23514', constraint = 'tenant_clinic_phone_required';
  end if;
  -- M12-02a: the mark "moved out" is set once or cleared, never changed, and only on an active tenant in maintenance that
  -- stays so in the same statement and has no offboarding step
  if (new.moved_out_at is distinct from old.moved_out_at or new.moved_to is distinct from old.moved_to)
     and ((old.moved_out_at is not null and new.moved_out_at is not null)
          or old.state <> 'active' or new.state <> 'active'
          or old.mode <> 'maintenance' or new.mode <> 'maintenance'
          or old.offboarding_step is not null or new.offboarding_step is not null) then
    raise exception 'illegal tenant lifecycle transition' using errcode = '23514', constraint = 'tenant_moved_out';
  end if;
  if new.state = old.state and new.mode = old.mode then
    return new;
  end if;
  -- M12-02a: a tenant moved out changes its state or mode in two ways only: the freeze of its offboarding, from
  -- maintenance (mode normal with it: the export kinds are held in maintenance), and the tombstone (checked below)
  if old.moved_out_at is not null then
    if old.state = 'active' and old.mode = 'maintenance' and old.offboarding_step = 1
       and new.state = 'offboarding' and new.mode = 'normal' and new.offboarding_step = 2 then
      return new;
    end if;
    if not (old.state = 'offboarding' and new.state = 'deleted' and new.mode = old.mode) then
      raise exception 'illegal tenant lifecycle transition' using errcode = '23514', constraint = 'tenant_moved_out';
    end if;
  end if;
  -- once an offboarding is requested, the only state changes left are the freeze and the tombstone
  if old.offboarding_step is not null and new.state not in ('offboarding', 'deleted') then
    raise exception 'illegal tenant lifecycle transition' using errcode = '23514';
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
  -- M11-14: the freeze (step 2) and the tombstone (after step 5)
  if new.mode = old.mode and new.mode = 'normal' and old.state in ('active', 'suspended')
     and new.state = 'offboarding' and old.offboarding_step = 1 and new.offboarding_step = 2 then
    return new;
  end if;
  if new.mode = old.mode and old.state = 'offboarding' and new.state = 'deleted'
     and old.offboarding_step = 5 and new.offboarding_step = 5 and new.deleted_at is not null then
    return new;
  end if;
  raise exception 'illegal tenant lifecycle transition' using errcode = '23514';
end
$$;
revoke all on function platform.tenant_lifecycle_guard() from public;
create or replace trigger tenant_lifecycle_guard
  before update of state, mode, offboarding_step, offboarding_ticket, offboarding_requested_at, offboarding_export_id,
                   offboarding_receipt_sha256, offboarding_wait_until, deleted_at, moved_out_at, moved_to
  on platform.tenant
  for each row execute function platform.tenant_lifecycle_guard();

-- SUPPORTED_SCHEMA {min: 73, latest: 73}: the lifecycle, offboarding and restore tools read moved_out_at, which schema 72
-- does not have (42703).
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 73';

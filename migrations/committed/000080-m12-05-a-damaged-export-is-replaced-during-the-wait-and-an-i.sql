--! Previous: sha1:bf021273f5b75352852cb2d1022679b4f7f73bad
--! Hash: sha1:8d2e6afbf9f9939182b232ddfd84f7967780c3b7
--! Message: M12-05 a damaged export is replaced during the wait and an index on the Meta lead id

-- Write the migration here. Expand/contract only (PADR-025).

-- M12-05 (PADR-030, PADR-031): an offboarding whose confirmed export was damaged during the wait gets a new export.
-- Until now the guard let the steps only advance, so such a clinic stayed frozen for good: the deletion refuses a damaged export,
-- and no new one could be recorded.
--  1. tenant_lifecycle_guard: the body of 000073 with one more way (each place is named M12-05): step 4 -> 3, only while the
--     tenant stays offboarding, only with another export id, and only when the receipt and the end of the wait are cleared by the
--     same statement. So nothing of the old receipt counts for the new export, and the full wait begins again with its own.
--     Step 5 (the deletion began) has no way back. That the old export is damaged is checked by the command
--     (src/platform/tenancy/offboarding.ts): the database cannot read files.
--  2. inquiry.first_touch_identifier: an index on the Meta lead id. Every Meta lead asks whether this clinic has a Lead of that
--     id already (src/modules/inquiry/commands.ts, hasLeadOfMetaLead), inside the transaction that makes the Lead.
-- Expand only and re-runnable: a function is replaced in place, the trigger, rights and policies stay, nothing is rewritten. The
-- index is built non-concurrently, which is acceptable only because nothing is deployed yet (the rule in 000043): it takes a SHARE
-- lock, so new Leads wait for the build and reads go on. An older release never writes step 4 -> 3, so nothing changes for it.
set local lock_timeout = '5s';

create index if not exists first_touch_identifier_meta_lead on inquiry.first_touch_identifier (tenant_id, meta_lead_id)
  where meta_lead_id is not null;

create or replace function platform.tenant_lifecycle_guard() returns trigger
  language plpgsql
  set search_path = pg_catalog
as $$
declare
  -- M12-05: the one way back. The export the clinic confirmed was damaged while it waited: another export takes its place, the
  -- receipt and the end of the wait are cleared by the same statement, and step 4 (receipt, whole wait) is done again
  replaces_export constant boolean := coalesce(
    old.state = 'offboarding' and new.state = 'offboarding' and new.mode = old.mode
    and old.offboarding_step = 4 and new.offboarding_step = 3
    and new.offboarding_export_id is distinct from old.offboarding_export_id and new.offboarding_export_id is not null
    and new.offboarding_receipt_sha256 is null and new.offboarding_wait_until is null, false);
begin
  -- M12-02a: counted for every writer, before anyone is let through; a value given by the statement is ignored
  new.mode_changes := old.mode_changes + case when new.mode is distinct from old.mode then 1 else 0 end;
  -- only the provisioning role's writes are lifecycle commands (the policy above bounds that role too). Membership,
  -- not a name compare, so a role acting as crm_provisioner is held to the same pairs. Other roles: crm_app has no
  -- UPDATE on platform.tenant at all, and the owner's migrations are not lifecycle commands. A superuser counts as a
  -- member of every role, so it is let through explicitly (bootstrap and test fixtures, never the application).
  if not pg_has_role(current_user, 'crm_provisioner', 'member') or current_setting('is_superuser') = 'on' then
    return new;
  end if;
  -- M11-14: the offboarding steps advance one at a time and never go back or restart (M12-05: but for a replaced export)
  if new.offboarding_step is distinct from old.offboarding_step and not replaces_export then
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
  -- of the wait with step 4; deleted_at with the tombstone.
  -- What the database guards: while the step stays 4, and from step 5 on, neither the checksum nor the end of the wait changes.
  -- They are only cleared, both at once, by the way back to step 3 with another export (M12-05), and written anew by a new step 4.
  -- What only the command guards (offboarding.ts): that the replaced export was damaged, that the new export and its checksum are
  -- real, that a new wait is the full one, and that the wait is over when step 5 begins
  if (new.offboarding_ticket is distinct from old.offboarding_ticket
      or new.offboarding_requested_at is distinct from old.offboarding_requested_at)
     and not (old.offboarding_step is null and new.offboarding_step = 1) then
    raise exception 'illegal tenant lifecycle transition' using errcode = '23514';
  end if;
  if new.offboarding_export_id is distinct from old.offboarding_export_id
     and not (old.offboarding_step in (2, 3) and new.offboarding_step = 3 and new.offboarding_export_id is not null)
     and not replaces_export then
    raise exception 'illegal tenant lifecycle transition' using errcode = '23514';
  end if;
  if (new.offboarding_receipt_sha256 is distinct from old.offboarding_receipt_sha256
      or new.offboarding_wait_until is distinct from old.offboarding_wait_until)
     and not (old.offboarding_step = 3 and new.offboarding_step = 4)
     and not replaces_export then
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
  -- stays so in the same statement and has no offboarding step. A target sealed by a cancel (no moved_target_changes) is
  -- never unsealed
  if (new.moved_out_at is distinct from old.moved_out_at or new.moved_to is distinct from old.moved_to
      or new.moved_target_changes is distinct from old.moved_target_changes)
     and ((old.moved_out_at is not null and (new.moved_out_at is not null or old.moved_target_changes is null))
          or old.state <> 'active' or new.state <> 'active'
          or old.mode <> 'maintenance' or new.mode <> 'maintenance'
          or old.offboarding_step is not null or new.offboarding_step is not null) then
    raise exception 'illegal tenant lifecycle transition' using errcode = '23514', constraint = 'tenant_moved_out';
  end if;
  -- M12-02a: the target of a move is claimed once, and its load is finished once; both only while active, in maintenance, not
  -- marked and without an offboarding step. The claim checks only that the tenant entered maintenance exactly once and never
  -- left it. That is also true of a clinic in use that is in maintenance for the first time: the real guard is the tool,
  -- which counts the tenant's records, connections, workflows and people first (src/platform/restore/run.ts)
  if (new.move_source is distinct from old.move_source or new.move_loaded_at is distinct from old.move_loaded_at)
     and ((new.move_source is distinct from old.move_source
           and (old.move_source is not null or old.mode_changes <> 1 or new.move_loaded_at is not null))
          or old.move_loaded_at is not null
          or old.state <> 'active' or new.state <> 'active'
          or old.mode <> 'maintenance' or new.mode <> 'maintenance'
          or old.moved_out_at is not null or new.moved_out_at is not null
          or old.offboarding_step is not null or new.offboarding_step is not null) then
    raise exception 'illegal tenant lifecycle transition' using errcode = '23514', constraint = 'tenant_move_unfinished';
  end if;
  if new.state = old.state and new.mode = old.mode then
    return new;
  end if;
  -- M12-02a: the target of a move whose load has not finished changes its state or mode only when the move was cancelled
  -- (marked): then only to be offboarded, below
  if old.move_source is not null and old.move_loaded_at is null and old.moved_out_at is null then
    raise exception 'illegal tenant lifecycle transition' using errcode = '23514', constraint = 'tenant_move_unfinished';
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

-- SUPPORTED_SCHEMA {min: 78, latest: 80}: on 79 only that one command is refused (out_of_order), as today.
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 80';

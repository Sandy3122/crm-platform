--! Previous: sha1:703a9edd4866c06c61891e2686039069fdecbb56
--! Hash: sha1:534f15b5150a55aaad95e02b7170e2f97d5b2df6
--! Message: M11-14: tenant offboarding, the deletion role and the step guard

-- Write the migration here. Expand/contract only (PADR-025).

-- M11-14 (PADR-031, PADR-045, PADR-048, PADR-081, PADR-097): offboarding with the human gate. Expand only, re-runnable:
-- nullable columns, one new tenant table, one new work-queue column with a default, the lifecycle policy and guard
-- widened, and the grants of the deletion role. An older release never reads the new columns; this build on the old
-- schema would fail on work_item.runs_when_offboarding (42703), so SUPPORTED_SCHEMA.min moves with this migration.
--
-- 1. platform.tenant gains the offboarding record (one set of columns per tenant, written only by the provisioning role
--    through tools/ops/offboard-tenant.ts): the step reached (1..5), the ticket, the export the tenant took out, the
--    SHA-256 of its manifest the admin confirmed, the end of the waiting period, and when the tenant was deleted.
-- 2. platform.tenant_offboarding_event: what each step did (codes, ids and counts only), kept after the deletion
--    so the exit is still on record when the tenant's own audit trail is gone. Insert-only for the provisioning role.
-- 3. platform.work_item.runs_when_offboarding: copied from the kind at enqueue, like runs_when_suspended. The claim
--    serves an offboarding tenant only items that say true (the export and its cleanup).
-- 4. provisioner_lifecycle (restrictive) now also lets the provisioning role update an offboarding tenant's row and
--    move it into offboarding or deleted; tenant_lifecycle_guard pairs old and new: the steps advance by one, active
--    or suspended -> offboarding only with step 2, offboarding -> deleted only after step 5 with deleted_at set, nothing
--    out of deleted (the policy already refuses any update of a deleted row).
-- 5. crm_deleter (made by tools/db/bootstrap.ts like crm_eraser, never here): an ordinary role under row level
--    security that may DELETE the rows of every tenant table except the kept ones (bundles, invoices, payments,
--    retention holds, the offboarding events), and nothing else: no SELECT, INSERT or UPDATE anywhere, and no right on
--    the iam tables (shared by every tenant, without row level security). platform.protect_tenant_table gives a tenant
--    table made later the same DELETE grant.
-- platform.tenant and platform.work_item are read on every request and every claim: give up loudly rather than queue.
-- Locks in one order: platform.work_item first, then platform.tenant (never back to work_item).
set local lock_timeout = '5s';

-- 3 (first, for the lock order). the work queue: kinds that run while their tenant is offboarding ----------------------
alter table platform.work_item add column if not exists runs_when_offboarding boolean not null default false;
grant select (runs_when_offboarding) on platform.work_item to crm_dispatcher;
-- the deletion role's grant on the work queue is given here too, so nothing below touches work_item again
do $deleter_queue$
begin
  if not exists (select 1 from pg_roles where rolname = 'crm_deleter') then
    raise exception 'role crm_deleter is missing: run "npm run setup:dev" (or the bootstrap) before migrating';
  end if;
end
$deleter_queue$;
grant usage on schema platform to crm_deleter;
revoke all on platform.work_item from crm_deleter;
grant delete on platform.work_item to crm_deleter;

-- 1. the offboarding record on the tenant row --------------------------------------------------------------------------
alter table platform.tenant add column if not exists offboarding_step smallint;
alter table platform.tenant add column if not exists offboarding_ticket text;
alter table platform.tenant add column if not exists offboarding_requested_at timestamptz;
alter table platform.tenant add column if not exists offboarding_export_id uuid;
alter table platform.tenant add column if not exists offboarding_receipt_sha256 text;
alter table platform.tenant add column if not exists offboarding_wait_until timestamptz;
alter table platform.tenant add column if not exists deleted_at timestamptz;
alter table platform.tenant drop constraint if exists tenant_offboarding_step_range;
alter table platform.tenant add constraint tenant_offboarding_step_range
  check (offboarding_step is null or offboarding_step between 1 and 5);
alter table platform.tenant drop constraint if exists tenant_offboarding_receipt_shape;
alter table platform.tenant add constraint tenant_offboarding_receipt_shape
  check (offboarding_receipt_sha256 is null or offboarding_receipt_sha256 ~ '^[0-9a-f]{64}$');
alter table platform.tenant drop constraint if exists tenant_offboarding_ticket_shape;
alter table platform.tenant add constraint tenant_offboarding_ticket_shape
  check (offboarding_ticket is null or offboarding_ticket ~ '^[A-Za-z0-9_.:-]{1,64}$');
comment on column platform.tenant.offboarding_step is
  'M11-14/PADR-031: the offboarding step recorded last (1 request, 2 freeze, 3 export, 4 receipt confirmed, 5 deletion started); null when not offboarding.';
comment on column platform.tenant.offboarding_receipt_sha256 is
  'M11-14: the SHA-256 (hex) of the export manifest the tenant admin confirmed receiving; compared to the step 3 export.';
comment on column platform.tenant.offboarding_wait_until is
  'M11-14: the end of the waiting period after the confirmation (platform clock + 30 days); deletion is refused before it.';
comment on column platform.tenant.deleted_at is
  'M11-14: when the deletion finished and the tenant became a tombstone (state deleted); the id is never used again.';

grant select (offboarding_step, offboarding_ticket, offboarding_requested_at, offboarding_export_id,
              offboarding_receipt_sha256, offboarding_wait_until, deleted_at)
  on platform.tenant to crm_provisioner;
grant update (offboarding_step, offboarding_ticket, offboarding_requested_at, offboarding_export_id,
              offboarding_receipt_sha256, offboarding_wait_until, deleted_at)
  on platform.tenant to crm_provisioner;

-- 2. the offboarding events (kept after the deletion) -------------------------------------------------------------------
create table if not exists platform.tenant_offboarding_event (
  tenant_id uuid not null default platform.current_tenant_id() references platform.tenant (id),
  id        uuid primary key default uuidv7(),
  at        timestamptz not null,
  step      smallint not null check (step between 1 and 5),
  action    text not null check (action ~ '^[a-z][a-z0-9_.]{0,63}$'),
  operator  text check (operator is null or operator ~ '^[A-Za-z0-9_.:-]{1,64}$'),
  ticket    text check (ticket is null or ticket ~ '^[A-Za-z0-9_.:-]{1,64}$'),
  -- codes, ids and counts only: never a name, a number or an address
  data      jsonb not null default '{}'::jsonb check (jsonb_typeof(data) = 'object')
);
create index if not exists tenant_offboarding_event_tenant on platform.tenant_offboarding_event (tenant_id, at);
alter table platform.tenant_offboarding_event enable row level security;
alter table platform.tenant_offboarding_event force row level security;
drop policy if exists tenant_isolation on platform.tenant_offboarding_event;
create policy tenant_isolation on platform.tenant_offboarding_event
  using (tenant_id = platform.current_tenant_id());
revoke all on platform.tenant_offboarding_event from crm_app, crm_provisioner;
grant select on platform.tenant_offboarding_event to crm_app;
-- insert only: the provisioning role never reads tenant rows, so it writes without RETURNING
grant insert on platform.tenant_offboarding_event to crm_provisioner;
comment on table platform.tenant_offboarding_event is
  'M11-14/PADR-031: what each offboarding step did (codes, ids, counts); kept after the deletion. Insert-only.';

-- 4. the lifecycle policy and guard ----------------------------------------------------------------------------------------
drop policy if exists provisioner_lifecycle on platform.tenant;
create policy provisioner_lifecycle on platform.tenant as restrictive for update to crm_provisioner
  using (id = platform.current_tenant_id() and state in ('provisioning', 'active', 'suspended', 'offboarding'))
  with check (state in ('active', 'suspended', 'offboarding', 'deleted'));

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
    -- step 1 (the verified request) is recorded while the tenant is still active or suspended, in normal mode
    if new.offboarding_step = 1 and not (new.state = old.state and old.state in ('active', 'suspended')
                                         and new.mode = 'normal' and old.mode = 'normal') then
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
  if new.state = old.state and new.mode = old.mode then
    return new;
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
drop trigger if exists tenant_lifecycle_guard on platform.tenant;
create trigger tenant_lifecycle_guard
  before update of state, mode, offboarding_step, offboarding_ticket, offboarding_requested_at, offboarding_export_id,
                   offboarding_receipt_sha256, offboarding_wait_until, deleted_at
  on platform.tenant
  for each row execute function platform.tenant_lifecycle_guard();

-- 5. the deletion role's grants ----------------------------------------------------------------------------------------
do $migration$
declare
  t record;
begin
  if not exists (select 1 from pg_roles where rolname = 'crm_deleter') then
    raise exception 'role crm_deleter is missing: run "npm run setup:dev" (or the bootstrap) before migrating';
  end if;
  execute format('grant connect on database %I to crm_deleter', current_database());
  -- every table with a tenant_id column: DELETE, except the rows a deleted tenant keeps (PADR-097: invoices and the
  -- bundles and payments they point at; retention holds; the offboarding record). Nothing else: no SELECT, INSERT or
  -- UPDATE, so the role cannot read or change a row, only remove the rows row level security shows it (one tenant).
  for t in
    select n.nspname as s, c.relname as r
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where c.relkind in ('r', 'p')
       and n.nspname not in ('pg_catalog', 'information_schema', 'graphile_migrate', 'pg_toast', 'public')
       and exists (select 1 from pg_attribute a
                    where a.attrelid = c.oid and a.attname = 'tenant_id' and not a.attisdropped)
       and c.oid <> 'platform.work_item'::regclass  -- granted above (lock order)
  loop
    execute format('grant usage on schema %I to crm_deleter', t.s);
    execute format('revoke all on %I.%I from crm_deleter', t.s, t.r);
    if (t.s || '.' || t.r) not in ('platform.tenant_bundle', 'platform.tenant_invoice',
                                   'platform.tenant_bundle_payment', 'platform.retention_hold',
                                   'platform.tenant_offboarding_event') then
      execute format('grant delete on %I.%I to crm_deleter', t.s, t.r);
    end if;
  end loop;
end
$migration$;

-- the iam tables are shared by every tenant and have no row level security: the deletion role holds nothing on them
-- (a DELETE grant there would reach every tenant's and every operator's identity rows). Identity removal waits for the
-- owner's decision; offboarding records the people concerned (ids only).
revoke all on iam.identity, iam.identity_tenant, iam.identity_email, iam.identity_credential,
  iam.webauthn_challenge, iam.login_challenge from crm_deleter;

-- a tenant table made later gets the same DELETE grant (PADR-031 step 5), unless it is one of the kept tables
create or replace procedure platform.protect_tenant_table(t regclass)
  language plpgsql
  as $$
declare
  qualified text;
  nsp text;
begin
  execute format('alter table %s enable row level security', t);
  execute format('alter table %s force row level security', t);
  execute format('create policy tenant_isolation on %s using (tenant_id = platform.current_tenant_id())', t);
  select n.nspname || '.' || c.relname, n.nspname into qualified, nsp
    from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.oid = t;
  if qualified not in ('platform.tenant_bundle', 'platform.tenant_invoice', 'platform.tenant_bundle_payment',
                       'platform.retention_hold', 'platform.tenant_offboarding_event') then
    execute format('grant usage on schema %I to crm_deleter', nsp);
    execute format('grant delete on %s to crm_deleter', t);
  end if;
end
$$;
revoke all on procedure platform.protect_tenant_table(regclass) from public;

-- M11-14: the schema this migration leaves behind, after 000070. SUPPORTED_SCHEMA {min: 71, latest: 71}: the claim reads
-- platform.work_item.runs_when_offboarding and the offboarding tool platform.tenant's offboarding columns, which schema
-- 70 does not have (42703 on 70).
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 71';

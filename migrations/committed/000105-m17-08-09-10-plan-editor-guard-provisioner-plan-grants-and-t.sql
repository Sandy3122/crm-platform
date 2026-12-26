--! Previous: sha1:37eeb2e8519b8fab1572c69f59a24c1b39cd2382
--! Hash: sha1:793e71d90378e6157ddeec53f3bbceba863a269c
--! Message: M17-08/09/10 plan editor guard, provisioner plan grants and the daily decision mail log

-- Write the migration here. Expand/contract only (PADR-025).
--
-- M17-08 / M17-09 (PADR-097, PADR-102, the operator console). Number given at db:commit. Expand only: grants, one trigger
-- and one new platform table; an older release neither writes the plan catalogue nor reads the new table.
--
-- 1. The plan editor (Platform -> Plans, owner only): the console writes platform.plan as crm_provisioner (src/platform/
--    limits/plan-editor.ts), the role that already writes platform.tenant_plan; crm_app keeps reading it only. Until now
--    only migrations wrote it. The provisioner may insert a plan and change its limits and bounds; never its code, never
--    delete one (tenant_plan refers to it).
--    A guard trigger refuses a catalogue row the override check of platform.tenant_plan could not live with: every limit a
--    whole number >= 0, a bounds entry for each limit and none other, min and max whole numbers with
--    0 <= min <= value <= max. The message names no value. (Whether a business's override still fits new bounds is asked
--    by the console before the write, per business: crm_app sees no tenant_plan row without a tenant.)
-- 2. platform.ops_daily_mail: one row per (mail, day), so the daily "Needs a decision" mail to our owners goes once a day
--    however many worker copies run (the worker's hourly scheduler claims the row; tries counted, sent_at set after the
--    send; a try holds the row for 50 minutes). Codes, a date, counts and times only. No tenant_id (approved in tools/checks/db-catalog.ts): platform-wide.
set local lock_timeout = '5s';

do $m17_08$
begin
  -- re-runnable: graphile-migrate applies current.sql again on every watch
  if to_regclass('platform.ops_daily_mail') is null then
    create table platform.ops_daily_mail (
      kind        text not null check (kind ~ '^[a-z][a-z0-9_]{0,63}$'),
      day         date not null,
      tries       integer not null default 0 check (tries between 0 and 10),
      tried_at    timestamptz,
      sent_at     timestamptz,
      recipients  integer check (recipients between 0 and 1000),
      primary key (kind, day)
    );
    comment on table platform.ops_daily_mail is
      'M17-09/PADR-102: one row per daily operator mail and day (claimed by the worker so it goes once); codes, a date, counts and times only.';
  end if;
end
$m17_08$;
-- the grants outside the guard, so a change to them is applied again on every watch
grant select, insert on platform.ops_daily_mail to crm_app;
grant update (tries, tried_at, sent_at, recipients) on platform.ops_daily_mail to crm_app;

-- M17-08: the plan editor writes the catalogue as the provisioning role (it already writes platform.tenant_plan for
-- provisioning and set-plan); the application role only reads it (A1). Columns only: never a delete, never a rename.
-- The revoke undoes an earlier draft of this file in a database where it ran; it changes nothing elsewhere.
revoke insert, update on platform.plan from crm_app;
grant insert (code, limits, bounds) on platform.plan to crm_provisioner;
grant update (limits, bounds) on platform.plan to crm_provisioner;

-- The catalogue check. Its own statement (create or replace), so a change is re-applied on every watch. Runs as the writer.
create or replace function platform.plan_guard() returns trigger
  language plpgsql set search_path = pg_catalog as $$
declare
  k text;
  v jsonb;
  b jsonb;
begin
  -- a limit name the code adds later comes with its own seed migration that writes it into EVERY plan (as 000068 did for
  -- exports_per_day): an update that adds it to one plan only is fine, but a plan that loses one is refused below
  if jsonb_typeof(new.limits) is distinct from 'object' or jsonb_typeof(new.bounds) is distinct from 'object' then
    raise exception 'plan limits and bounds are objects'
      using errcode = '23514', constraint = 'plan_catalogue_shape';
  end if;
  for k, v in select e.key, e.value from jsonb_each(new.limits) as e loop
    if k !~ '^[a-z][a-z0-9_]{0,63}$' or jsonb_typeof(v) <> 'number' then
      raise exception 'plan limit is not a whole number of at least 0'
        using errcode = '23514', constraint = 'plan_catalogue_shape';
    end if;
    if (v #>> '{}')::numeric <> trunc((v #>> '{}')::numeric) or (v #>> '{}')::numeric < 0 then
      raise exception 'plan limit is not a whole number of at least 0'
        using errcode = '23514', constraint = 'plan_catalogue_shape';
    end if;
    b := new.bounds -> k;
    if b is null or jsonb_typeof(b) <> 'object'
       or jsonb_typeof(b -> 'min') is distinct from 'number' or jsonb_typeof(b -> 'max') is distinct from 'number'
       or (b ? 'overridable' and jsonb_typeof(b -> 'overridable') is distinct from 'boolean') then
      raise exception 'plan limit has no bounds'
        using errcode = '23514', constraint = 'plan_catalogue_shape';
    end if;
    if (b ->> 'min')::numeric <> trunc((b ->> 'min')::numeric)
       or (b ->> 'max')::numeric <> trunc((b ->> 'max')::numeric)
       or (b ->> 'min')::numeric < 0
       or (b ->> 'min')::numeric > (v #>> '{}')::numeric
       or (v #>> '{}')::numeric > (b ->> 'max')::numeric then
      raise exception 'plan limit is outside its bounds'
        using errcode = '23514', constraint = 'plan_catalogue_shape';
    end if;
  end loop;
  -- a plan never loses a limit, and every plan names at least the limits of plan 1 (a missing limit would read as none)
  if tg_op = 'UPDATE' and exists (select 1 from jsonb_object_keys(old.limits) as x(k) where not (new.limits ? x.k)) then
    raise exception 'plan limit removed'
      using errcode = '23514', constraint = 'plan_catalogue_shape';
  end if;
  if new.code <> 'plan1' and exists (
       select 1 from platform.plan p, jsonb_object_keys(p.limits) as x(k)
        where p.code = 'plan1' and not (new.limits ? x.k)) then
    raise exception 'plan does not name every limit'
      using errcode = '23514', constraint = 'plan_catalogue_shape';
  end if;
  if exists (select 1 from jsonb_object_keys(new.bounds) as x(k) where not (new.limits ? x.k)) then
    raise exception 'plan bounds name a limit the plan does not have'
      using errcode = '23514', constraint = 'plan_catalogue_shape';
  end if;
  return new;
end
$$;
-- create or replace (PostgreSQL 14+): no ACCESS EXCLUSIVE lock on the plan table, which every request's plan read touches
create or replace trigger plan_guard before insert or update of limits, bounds on platform.plan
  for each row execute function platform.plan_guard();

-- ============================================================================================================================
-- Schema 105 (SUPPORTED_SCHEMA { min: 105, latest: 105 }): the worker's daily mail reads platform.ops_daily_mail (42P01 on
-- 104) and the plan editor writes platform.plan as crm_provisioner (42501 on 104).
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 105';

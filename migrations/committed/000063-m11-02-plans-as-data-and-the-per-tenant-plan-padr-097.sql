--! Previous: sha1:5c165bd4f11750714aa99132011e670f2ee4bf2e
--! Hash: sha1:e94b0f7892ca5748ee1b4048b0c01c2751943757
--! Message: m11-02 plans as data and the per-tenant plan (PADR-097)

-- Write the migration here. Expand/contract only (PADR-025).

-- M11-02 (PADR-022, PADR-082 point 2, PADR-097): plans as data and the per-tenant plan. Expand only: two new tables
-- and one trigger; an older release never reads them and keeps running on the code values (every tenant on plan 1).
--
-- 1. platform.plan: the plan catalogue, no tenant_id (approved in NON_TENANT_TABLES, tools/checks/db-catalog.ts). One
--    row per plan: `limits` (limit name -> value) and `bounds` (limit name -> {min, max}), the range an operator
--    override on a tenant of that plan must stay in. Seeded with today's code values (src/platform/limits PLANS);
--    bounds are min 0 and max 10 x the plan's own value. crm_app and crm_provisioner read it; nobody writes it but a
--    migration.
-- 2. platform.tenant_plan: the tenant's current plan, one row per tenant (standard tenant table, row level security
--    forced). `overrides` holds per-limit values that replace the plan's for this tenant; a BEFORE trigger refuses an
--    unknown limit name or a value outside the row's plan bounds (SQLSTATE 23514; a CHECK cannot read another table).
--    crm_app may only SELECT it. Writes: crm_provisioner, at provisioning (the plan 1 row) and through the operator
--    command tools/ops/set-plan.ts (insert or update, plus one audit row, in one transaction). No DELETE grant.
--    `updated_by` is an operator handle (a short code), never a name or an e-mail address.
-- 3. No migration-time backfill: a migration runs as crm_owner under FORCE row security with no tenant set, so it
--    cannot see the tenants (the same rule as 000041 and 000046). A tenant without a row resolves to plan 1 in code
--    (src/platform/limits/resolver.ts), which is exactly today's behaviour; provisioning writes the row from now on.
-- lock_timeout is local to this transaction: the foreign key to platform.tenant takes a lock there, and if it ever
-- queued behind a long transaction it gives up loudly instead of blocking.
do $m1102_plans$
begin
  -- re-runnable: graphile-migrate applies current.sql again on every watch
  if to_regclass('platform.tenant_plan') is not null then return; end if;

  set local lock_timeout = '5s';
  create table platform.plan (
    code        text primary key check (code ~ '^[a-z0-9_]{1,32}$'),
    limits      jsonb not null check (jsonb_typeof(limits) = 'object'),
    bounds      jsonb not null check (jsonb_typeof(bounds) = 'object')
      constraint plan_bounds_shape check (not jsonb_path_exists(bounds,
        '$.* ? (@.type() != "object" || !(exists(@.min)) || !(exists(@.max)) || @.min.type() != "number"
                || @.max.type() != "number" || @.min > @.max)')),
    created_at  timestamptz not null default now()
  );
  comment on table platform.plan is
    'M11-02/PADR-097: the plan catalogue. limits: limit name -> value; bounds: limit name -> {min,max[,overridable]}, the range a tenant override must stay in (overridable false: no override at all). Written only by migrations.';
  grant select on platform.plan to crm_app;
  -- the override trigger runs as the writer, and provisioning and the operator command write as crm_provisioner
  grant select on platform.plan to crm_provisioner;

  create table platform.tenant_plan (
    tenant_id       uuid not null default platform.current_tenant_id() references platform.tenant (id),
    plan_code       text not null references platform.plan (code),
    overrides       jsonb not null default '{}'::jsonb check (jsonb_typeof(overrides) = 'object'),
    effective_from  date not null,
    updated_at      timestamptz not null,
    updated_by      text not null check (updated_by ~ '^[A-Za-z0-9_.:-]{1,64}$'),
    primary key (tenant_id)
  );
  comment on table platform.tenant_plan is
    'M11-02/PADR-097: the tenant''s current plan and its per-limit overrides (checked against the plan bounds by a trigger). A missing row resolves to plan1 in code. updated_by is an operator handle or system code, never personal data.';
  call platform.protect_tenant_table('platform.tenant_plan');
  grant select on platform.tenant_plan to crm_app;
  -- provisioning inserts the plan 1 row; the operator command inserts or updates (never reads, never deletes)
  grant insert on platform.tenant_plan to crm_provisioner;
  grant update (plan_code, overrides, effective_from, updated_at, updated_by) on platform.tenant_plan to crm_provisioner;
  -- the operator command audits its change in the same transaction
  grant insert on platform.audit_log to crm_provisioner;
end
$m1102_plans$;

-- The seed: today's code values (src/platform/limits PLANS). Its own statement, an upsert, so the seed in every database
-- (a developer's included) always matches this file. Bounds: min 0, max 10 x the plan's own value. The rate limits
-- (partner_api_per_minute, ui_per_minute, search_per_user_per_minute) are read before the database, from the code, so
-- an override of them would do nothing: their bounds say overridable false and the trigger refuses any override.
insert into platform.plan (code, limits, bounds)
select p.code, p.limits,
       (select jsonb_object_agg(k, jsonb_build_object('min', 0, 'max', v::numeric * 10)
                 || case when k in ('partner_api_per_minute', 'ui_per_minute', 'search_per_user_per_minute')
                         then '{"overridable": false}'::jsonb else '{}'::jsonb end)
          from jsonb_each_text(p.limits) as e(k, v))
  from (values
    ('plan1', '{"locations": 3, "staff": 50, "webhook_endpoints": 3, "automation_actions_month": 10000,
                "ai_requests_month": 2000, "partner_api_per_minute": 60, "ui_per_minute": 600,
                "search_per_user_per_minute": 60, "contact_tag_definitions": 200, "tags_per_contact": 50}'::jsonb),
    ('plan2', '{"locations": 10, "staff": 200, "webhook_endpoints": 10, "automation_actions_month": 50000,
                "ai_requests_month": 10000, "partner_api_per_minute": 300, "ui_per_minute": 600,
                "search_per_user_per_minute": 60, "contact_tag_definitions": 200, "tags_per_contact": 50}'::jsonb)
  ) as p(code, limits)
on conflict (code) do update set limits = excluded.limits, bounds = excluded.bounds
  where (platform.plan.limits, platform.plan.bounds) is distinct from (excluded.limits, excluded.bounds);

-- The override check. Its own statement (create or replace), so a change to it is re-applied on every watch. Runs as
-- the writer (never SECURITY DEFINER); reads only the plan catalogue. The message names no value and no tenant.
create or replace function platform.tenant_plan_overrides_guard() returns trigger
  language plpgsql set search_path = pg_catalog as $$
declare
  b jsonb;
  k text;
  v jsonb;
  lim jsonb;
begin
  if new.overrides = '{}'::jsonb then return new; end if;
  select p.bounds into b from platform.plan p where p.code = new.plan_code;
  -- an unknown plan code: the foreign key refuses the row right after this trigger
  if b is null then return new; end if;
  for k, v in select e.key, e.value from jsonb_each(new.overrides) as e loop
    lim := b -> k;
    -- an unknown limit, a malformed bounds entry or a limit the plan does not let a tenant override
    if lim is null or jsonb_typeof(lim) <> 'object'
       or jsonb_typeof(lim -> 'min') is distinct from 'number' or jsonb_typeof(lim -> 'max') is distinct from 'number'
       or (lim -> 'overridable') = 'false'::jsonb then
      raise exception 'tenant_plan override names a limit that cannot be overridden'
        using errcode = '23514', constraint = 'tenant_plan_overrides_bounds';
    end if;
    -- the type first, in its own test: a string, a boolean, null, an array or an object never reaches a numeric cast
    if jsonb_typeof(v) <> 'number' then
      raise exception 'tenant_plan override is not a number'
        using errcode = '23514', constraint = 'tenant_plan_overrides_bounds';
    end if;
    if (v #>> '{}')::numeric <> trunc((v #>> '{}')::numeric)
       or (v #>> '{}')::numeric < (lim ->> 'min')::numeric
       or (v #>> '{}')::numeric > (lim ->> 'max')::numeric then
      raise exception 'tenant_plan override is outside the plan bounds'
        using errcode = '23514', constraint = 'tenant_plan_overrides_bounds';
    end if;
  end loop;
  return new;
end
$$;
drop trigger if exists tenant_plan_overrides_guard on platform.tenant_plan;
create trigger tenant_plan_overrides_guard before insert or update of plan_code, overrides on platform.tenant_plan
  for each row execute function platform.tenant_plan_overrides_guard();

-- M11-02: the schema this migration leaves behind, the next after 000062. Its own statement, outside the guarded block
-- above. SUPPORTED_SCHEMA {min: 63, latest: 63}: provisioning writes platform.tenant_plan and the automation engine
-- and the tag caps read it, so this build fails (42P01) on schema 62.
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 63';

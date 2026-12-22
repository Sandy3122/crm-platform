--! Previous: sha1:ec3a3b5f4f257a468de55399482ad197724b0552
--! Hash: sha1:c5c7ab3126d1f13cff538db1024811c2c983a0f2
--! Message: M11-11 export: tenant_export and the exports_per_day limit

-- Write the migration here. Expand/contract only (PADR-025).

-- lock_timeout is local to this migration's transaction: the foreign keys and the plan update take locks, and if one
-- ever queued behind a long transaction it gives up loudly instead of blocking.
set local lock_timeout = '5s';

-- M11-11 (PADR-030, PADR-021, PADR-022, PADR-074): the tenant export. Expand only: one new tenant table, two plan seed
-- values and the schema version; an older release never reads the table and never checks the new limit.
--
-- 1. platform.tenant_export: one row per export a staff Membership asked for (POST /v1/exports). Standard tenant table
--    (row level security forced, the standard policy, tenant_id from the context). `requested_by` is the Membership
--    (composite foreign key, so it can only name a Membership of the same tenant). `state` queued -> running -> done or
--    failed; `manifest` (file names, row counts, SHA-256, schema version: codes, numbers and ids only, never a value from
--    a record) is set exactly when the export is done; `error_code` is a short code. The files themselves live in the
--    files helper (src/platform/files), encrypted, under `exports/<id>/`, never in the database.
--    crm_app: SELECT, INSERT, UPDATE of the state columns only. No DELETE (offboarding, M11-14, decides that).
-- 2. The daily count (exports_per_day) reads requested_at: index (tenant_id, requested_at).
do $m1111_export$
begin
  -- re-runnable: graphile-migrate applies current.sql again on every watch
  if to_regclass('platform.tenant_export') is not null then return; end if;

  set local lock_timeout = '5s';
  create table platform.tenant_export (
    tenant_id     uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id            uuid not null default uuidv7(),
    requested_by  uuid not null,
    state         text not null default 'queued' check (state in ('queued', 'running', 'done', 'failed')),
    requested_at  timestamptz not null,
    finished_at   timestamptz,
    manifest      jsonb check (manifest is null or jsonb_typeof(manifest) = 'object'),
    error_code    text check (error_code is null or error_code ~ '^[a-z0-9_]{1,64}$'),
    primary key (tenant_id, id),
    -- composite: a foreign key check ignores row security, so a plain id could point into another tenant
    foreign key (tenant_id, requested_by) references iam.membership (tenant_id, id),
    constraint tenant_export_manifest_when_done check ((state = 'done') = (manifest is not null)),
    constraint tenant_export_finished_when_ended check ((state in ('done', 'failed')) = (finished_at is not null))
  );
  comment on table platform.tenant_export is
    'M11-11/PADR-030: a tenant export a Membership asked for. The files are in the files helper under exports/<id>/; manifest holds file names, row counts, SHA-256 and the schema version only.';
  call platform.protect_tenant_table('platform.tenant_export');
  create index tenant_export_requested_idx on platform.tenant_export (tenant_id, requested_at);
  grant select, insert on platform.tenant_export to crm_app;
  grant update (state, finished_at, manifest, error_code) on platform.tenant_export to crm_app;
end
$m1111_export$;

-- The plan seed: exports_per_day, 10 a day on both plans, override bounds 0..100 (10 x the plan's value, the same rule
-- as 000063). Its own statement, re-runnable: it only adds the key where it is missing and never changes another limit.
update platform.plan
   set limits = limits || '{"exports_per_day": 10}'::jsonb,
       bounds = bounds || '{"exports_per_day": {"min": 0, "max": 100}}'::jsonb
 where code in ('plan1', 'plan2')
   and not (limits ? 'exports_per_day' and bounds ? 'exports_per_day');

-- M11-11: the schema this migration leaves behind, the next after 000067 (M11-08). Its own statement, outside the
-- guarded block above. SUPPORTED_SCHEMA {min: 68, latest: 68}: the export routes and the usage answer read
-- platform.tenant_export, so this build fails (42P01) on schema 67.
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 68';

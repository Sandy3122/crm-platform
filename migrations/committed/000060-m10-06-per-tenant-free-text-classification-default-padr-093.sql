--! Previous: sha1:5836f2f9a509b6a1c714542b79d2cfb939591d05
--! Hash: sha1:da64417c1d34c3ad4d93a0baf29d94fed0f65cc7
--! Message: M10-06: per-tenant free-text classification default (PADR-093)

-- Write the migration here. Expand/contract only (PADR-025).

-- M10-06 (PADR-093): the per-tenant default classification for a NEW free-text custom field created without an
-- explicit classification. Expand only: one new small tenant table; an older release never reads it and keeps running.
-- A missing row reads as 'normal' (today's behaviour). Nothing existing is reclassified. 'sensitive' is left out on
-- purpose: the default is only ever normal or health. No DELETE grant: a tenant always has a way back to a value.
-- lock_timeout is local to this transaction: the foreign key to platform.tenant takes a lock there, and if it ever
-- queued behind a long transaction it gives up loudly instead of blocking.
do $m1006_field_settings$
begin
  -- re-runnable: graphile-migrate applies current.sql again on every watch
  if to_regclass('platform.field_settings') is not null then return; end if;

  set local lock_timeout = '5s';
  create table platform.field_settings (
    tenant_id          uuid not null default platform.current_tenant_id() references platform.tenant (id),
    free_text_default  text not null default 'normal'
      check (free_text_default in ('normal', 'health')),
    version            integer not null default 1,
    updated_at         timestamptz not null default now(),
    primary key (tenant_id)
  );
  comment on table platform.field_settings is
    'M10-06/PADR-093: per-tenant default classification for a NEW free-text custom field created without an explicit classification. A missing row reads as normal (today''s behaviour). Not retroactive.';
  call platform.protect_tenant_table('platform.field_settings');
  grant select, insert, update on platform.field_settings to crm_app;
  -- provisioning writes the first row of a new tenant and reads nothing back
  grant insert on platform.field_settings to crm_provisioner;
end
$m1006_field_settings$;

-- M10-06: the schema this migration leaves behind, the next after 000059. Its own statement, outside the guarded block
-- above. SUPPORTED_SCHEMA {min: 60, latest: 60}: provisioning and the create-field route read and write the new table,
-- so this build fails on schema 59.
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 60';

--! Previous: sha1:ac5098acf3e2241a371a51df7d8faf976c63aedd
--! Hash: sha1:826e3a97d4551160f4087f0a81feb38dca051835
--! Message: M11-07 suspension: suspended_at, clinic phone and the holding reply mark

-- Write the migration here. Expand/contract only (PADR-025).

-- M11-07 (PADR-098, PADR-031): suspension behaviour. Expand only, re-runnable: three nullable columns; an older release
-- never reads them.
--
-- 1. platform.tenant.suspended_at: when the current suspension began (null when not suspended). Written by the
--    lifecycle command (M11-08, through its lifecycle policies) as the provisioning role, never by the application role.
-- 2. platform.tenant.clinic_phone: the per-tenant clinic phone the holding reply names (E.164, a business number, never
--    a patient's). Null means no holding reply is sent. Written by the operator path as the provisioning role.
-- 3. inbound.whatsapp_conversation.holding_reply_at: when the last holding reply was queued for this conversation, so
--    at most one goes out per conversation per 24 hours while the tenant is suspended. Written by crm_app (column grant).
-- No new policy on platform.tenant (M11-08 owns the lifecycle transitions); crm_app already reads its own tenant row.
-- The provisioner's column grant below is bounded by the restrictive provisioner_activate policy (000002): until
-- M11-08's lifecycle policies land it can set these columns only while a tenant is being provisioned.
set local lock_timeout = '5s';
alter table platform.tenant add column if not exists suspended_at timestamptz;
alter table platform.tenant add column if not exists clinic_phone text;
alter table platform.tenant drop constraint if exists tenant_clinic_phone_check;
alter table platform.tenant
  add constraint tenant_clinic_phone_check check (clinic_phone is null or clinic_phone ~ '^\+[1-9][0-9]{6,14}$');
comment on column platform.tenant.suspended_at is
  'M11-07/PADR-098: when the current suspension began; null when the tenant is not suspended.';
comment on column platform.tenant.clinic_phone is
  'M11-07/PADR-098: the clinic''s own phone (E.164) named in the holding reply while suspended; null = no holding reply.';
grant update (suspended_at, clinic_phone) on platform.tenant to crm_provisioner;

alter table inbound.whatsapp_conversation add column if not exists holding_reply_at timestamptz;
comment on column inbound.whatsapp_conversation.holding_reply_at is
  'M11-07/PADR-098: when the last holding reply was queued for this conversation (at most one per 24 h while suspended).';
grant update (holding_reply_at) on inbound.whatsapp_conversation to crm_app;

-- M11-07: the schema this migration leaves behind, the next after 000065. SUPPORTED_SCHEMA {min: 66, latest: 66}: the
-- send path and inbound processing read platform.tenant.clinic_phone and the holding reply column, so this build fails
-- (42703) on schema 65.
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 66';

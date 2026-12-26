--! Previous: sha1:5048f946cc91f37677375445499384f4646926d0
--! Hash: sha1:1cb311ec495eab76949560f1d7d6a134c487a6cf
--! Message: M17-20/21 platform settings, platform keys and the system mail delivery log

-- Write the migration here. Expand/contract only (PADR-025).
--
-- M17-20 / M17-21 (PADR-102; the owner's standing permission for M17 of 2026-12-26): platform settings, platform app keys and
-- the e-mail delivery record of the operator console. Three new platform tables, no tenant_id (our own platform data, not a
-- business's), so no row security; each listed in tools/checks/db-catalog.ts.
--  * platform.platform_setting: platform-wide numbers an owner changes in the console (today the sign-up daily limit). The
--    code falls back to the deployment setting when no row exists, so the table may stay empty.
--  * platform.platform_key: which platform app keys (Meta app secret, Google sign-in secret, ...) are in the secret store and
--    when they changed. Only the store's opaque reference is kept, never a value (PADR-079 decision 10).
--  * platform.mail_delivery: one row per system e-mail the platform tried to send: kind, result, an error code, the business
--    when the mail names one, and the keyed hash of the address (HMAC, the identity key; never the address). Never rewritten;
--    rows older than 90 days are deleted by the recorder, so crm_app may delete but never update.
--  * platform.tenant gets a check that its id is never the nil uuid: the secret store keeps platform app keys at that scope
--    (PLATFORM_SECRET_SCOPE), so no business may ever have it as its id. Added NOT VALID, which takes an ACCESS EXCLUSIVE lock
--    on platform.tenant that is held until this migration commits (the wait for it is capped at 1 s by lock_timeout, so a
--    long transaction makes the migration fail and be retried instead of queueing every request behind it); then validated.
--    Keep the rest of this migration short for that reason: platform.tenant is read on every request.
-- Expand only: new tables and one check every existing row already meets; nothing reads the tables in the previous release.
set local lock_timeout = '5s';

do $m17_20$
begin
  -- re-runnable: graphile-migrate applies current.sql again on every watch
  if to_regclass('platform.platform_setting') is null then
    create table platform.platform_setting (
      -- a pattern only: the list of known settings is the code's (PLATFORM_SETTINGS), which refuses any other name
      name        text primary key check (name ~ '^[a-z][a-z0-9_]{1,63}$'),
      value_int   integer not null check (value_int between 0 and 100000),
      changed_at  timestamptz not null,
      changed_by  uuid not null references platform.operator (id)
    );
    comment on table platform.platform_setting is
      'M17-20/PADR-102: platform-wide numbers an owner sets in the operator console; no row = the deployment setting';
  end if;

  if to_regclass('platform.platform_key') is null then
    create table platform.platform_key (
      name        text primary key check (name ~ '^[a-z][a-z0-9_]{1,63}$'),
      secret_ref  text not null unique check (secret_ref ~ '^sec_[a-z][a-z0-9._]{0,59}_[0-9a-f]{32}$'),
      created_at  timestamptz not null,
      changed_at  timestamptz not null,
      changed_by  uuid not null references platform.operator (id)
    );
    comment on table platform.platform_key is
      'M17-20/PADR-102: platform app keys in the secret store: the opaque reference and the change time only, never a value';
    -- the reference is in src/app/secret-references.ts (the one list of reference columns); its secret is at the platform
    -- scope, so no business's orphan report ever offers it
  end if;

  if to_regclass('platform.mail_delivery') is null then
    create table platform.mail_delivery (
      id            uuid primary key default uuidv7(),
      at            timestamptz not null,
      kind          text not null check (kind ~ '^[a-z][a-z0-9_]{1,63}$'),
      result        text not null check (result in ('sent', 'failed', 'bounced')),
      error_code    text check (error_code ~ '^[A-Za-z][A-Za-z0-9_]{0,31}$'),
      -- the business the mail was about, when it names one; no foreign key: a business may be deleted while its rows age out
      business_id   uuid,
      address_hash  bytea not null check (octet_length(address_hash) = 32),
      constraint mail_delivery_error_only_on_failure check (result = 'sent' or error_code is not null)
    );
    create index mail_delivery_at on platform.mail_delivery (at);
    create index mail_delivery_address on platform.mail_delivery (address_hash, at desc);
    comment on table platform.mail_delivery is
      'M17-21/PADR-102: system e-mail attempts: kind, result, error code, business id and the HMAC of the address; never an address; kept 90 days';
  end if;
end
$m17_20$ language plpgsql;

-- the grants outside the guards, so a re-run (graphile-migrate watch) always ends with exactly these rights
grant select, insert, update (value_int, changed_at, changed_by) on platform.platform_setting to crm_app;
-- delete: a new key's row is removed again when the store refuses its value (src/platform/settings/index.ts)
grant select, insert, update (changed_at, changed_by), delete on platform.platform_key to crm_app;
grant select, insert, delete on platform.mail_delivery to crm_app;

-- platform.tenant: never the nil uuid as a business id
set local lock_timeout = '1s';
do $m17_20_nil$
begin
  if not exists (
    select 1 from pg_constraint where conrelid = 'platform.tenant'::regclass and conname = 'tenant_id_not_nil'
  ) then
    alter table platform.tenant
      add constraint tenant_id_not_nil check (id <> '00000000-0000-0000-0000-000000000000'::uuid) not valid;
    alter table platform.tenant validate constraint tenant_id_not_nil;
  end if;
end
$m17_20_nil$ language plpgsql;

-- ===================================================================================================================
-- 103 WHEN COMMITTED. SUPPORTED_SCHEMA {min: 103, latest: 103}: sign-up reads platform.platform_setting, the mail recorder
-- writes platform.mail_delivery and the console reads and writes platform.platform_key (42P01 on 102).
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 103';

--! Previous: sha1:03445b81a06e75ea6c67b8d38c6e99b831e78e1a
--! Hash: sha1:703a9edd4866c06c61891e2686039069fdecbb56
--! Message: M11-15: signup purpose and tenant on the sign-in challenge

-- Write the migration here. Expand/contract only (PADR-025).

-- iam.login_challenge is read on every sign-in: give up loudly rather than queue behind a long transaction.
set local lock_timeout = '5s';

-- M11-15 (PADR-021, PADR-060, PADR-071): self-serve signup reuses the e-mail code table instead of a second one.
-- Expand only, re-runnable: two columns with safe defaults; an older release never reads them and keeps working (its
-- inserts get purpose 'sign_in', which is what it means).
--
-- 1. purpose: what the code is for. 'sign_in' (every existing row and every code an older release writes) or 'signup'
--    (POST /v1/signup/start). Sign-in reads only its own purpose and signup only its own, so a signup code can never
--    sign anyone in and a sign-in code can never create a tenant.
-- 2. signup_tenant_id: the id of the tenant a signup code made, written in the SAME statement that uses the code up
--    (consumed_at), so two verifies with one code give one tenant. An id only, no foreign key: the tenant is created after
--    the code is claimed, by the provisioning command, with this id (a retry hits the tenant's primary key). The daily
--    signup cap counts these rows. Not named tenant_id on purpose: this is a platform table (NON_TENANT_TABLES), and the
--    column is a pointer, not a row-level-security scope.
-- No clinic name, address or other personal data is stored: the e-mail is the existing keyed hash, the code its HMAC.
-- crm_app already has select, insert, update, delete on the table (000004); nothing new is granted.
alter table iam.login_challenge add column if not exists purpose text not null default 'sign_in';
alter table iam.login_challenge add column if not exists signup_tenant_id uuid;

do $migration$
begin
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'iam.login_challenge'::regclass and conname = 'login_challenge_purpose_check'
  ) then
    alter table iam.login_challenge
      add constraint login_challenge_purpose_check check (purpose in ('sign_in', 'signup')) not valid;
  end if;
end
$migration$;
-- The ADD above (NOT VALID) still takes a brief ACCESS EXCLUSIVE lock, bounded by lock_timeout, but scans nothing. The
-- VALIDATE below scans the rows (a day of codes at most) under SHARE UPDATE EXCLUSIVE, which lets reads and writes go on.
alter table iam.login_challenge validate constraint login_challenge_purpose_check;

-- the daily cap: tenants made by signup since the start of the UTC day (a few rows a day; partial, so it stays tiny)
create index if not exists login_challenge_signup_made_idx
  on iam.login_challenge (consumed_at) where signup_tenant_id is not null;

-- M11-15: the schema this migration leaves behind, the next after 000069 (M11-12). SUPPORTED_SCHEMA {min: 70,
-- latest: 70}: sign-in and signup read and write iam.login_challenge.purpose, which schema 69 does not have (42703).
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 70';

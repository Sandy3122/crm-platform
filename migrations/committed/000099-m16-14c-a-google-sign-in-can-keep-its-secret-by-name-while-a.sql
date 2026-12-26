--! Previous: sha1:3ba1a26f50f0b7aa4e6c4e44a9f5fadc12467f09
--! Hash: sha1:07c4e37a741fefd096bfd7acc9374fb264f217f5
--! Message: m16-14c a google sign-in can keep its secret by name while an account is picked

-- Write the migration here. Expand/contract only (PADR-025).
--
-- M16-14c (outline .local/m16-plans/m16-14c-outline.md, option B approved 2026-12-26): "Sign in, then pick from lists". 99 WHEN
-- JOINED (ad cost is 000098): the schema number is set once, at the end of this file.
--
--  * adresult.google_sign_in.secret_ref: the reference of the refresh token a "Pick from a list" sign-in got back, kept while the
--    person picks (30 minutes from its use, GOOGLE_PICK_MS). Never the token. The reference is written in the SAME update that uses
--    the sign-in (before the token is stored: reserve, then store, as 12b-1), so a crash in between leaves a row that names a secret
--    that is not there, never a secret no row names. It is never set to another value.
--  * adresult.google_sign_in.pick_ended_at: when the pick was ended early (a new sign-in, cancel, the Google connection removed, the
--    pick saved). Its secret is removed then; the row itself goes only after the 30 minutes (work kind adresult.google_pick_end and
--    the hourly clean-up), so a token stored late is still found and removed.
--  * Not exported, not restored (not-exported.ts already lists the table); offboarding ends it with the connections (the step
--    ad_result_connections) and every secret carries the business's tag for removeAllOf.
-- Rights: crm_app may update secret_ref and pick_ended_at (besides used_at); the guard below keeps both one-way.
-- Locks: ADD COLUMN without a default and a new CHECK on a 10-minute table: the catalogue and one short scan. Give up loudly rather
-- than queue.
set local lock_timeout = '5s';

alter table adresult.google_sign_in add column if not exists secret_ref text;
alter table adresult.google_sign_in add column if not exists pick_ended_at timestamptz;

do $m16_14c$
begin
  if not exists (select 1 from pg_constraint where conname = 'google_sign_in_secret_ref_valid'
                  and conrelid = 'adresult.google_sign_in'::regclass) then
    alter table adresult.google_sign_in add constraint google_sign_in_secret_ref_valid
      check (secret_ref is null or secret_ref ~ '^sec_google_ads_pick_[0-9a-f]{32}$');
  end if;
  -- the reference comes only with the use; it may be emptied any time (secret first, then the reference, then the row)
  if not exists (select 1 from pg_constraint where conname = 'google_sign_in_secret_after_use'
                  and conrelid = 'adresult.google_sign_in'::regclass) then
    alter table adresult.google_sign_in add constraint google_sign_in_secret_after_use
      check (secret_ref is null or used_at is not null);
  end if;
end
$m16_14c$;

-- Defense in depth inside the grants: the reference is written once, together with the use, and is otherwise only ever emptied
-- (never set to another one); an ended pick stays ended. A fixed search path: the function names only pg_catalog.
create or replace function adresult.google_sign_in_guard() returns trigger
  language plpgsql
  set search_path = pg_catalog
  as $$
begin
  if new.secret_ref is distinct from old.secret_ref
     and new.secret_ref is not null and (old.secret_ref is not null or old.used_at is not null or new.used_at is null) then
    raise exception 'a sign-in''s secret reference is written once, with its use' using errcode = '23514';
  end if;
  if old.pick_ended_at is not null and new.pick_ended_at is distinct from old.pick_ended_at then
    raise exception 'an ended pick stays ended' using errcode = '23514';
  end if;
  return new;
end
$$;
drop trigger if exists google_sign_in_guard on adresult.google_sign_in;
create trigger google_sign_in_guard before update on adresult.google_sign_in
  for each row execute function adresult.google_sign_in_guard();

-- A row that still names a secret is never deleted by the application role: the secret goes first, then the reference, then the
-- row (google-pick.ts). This holds the hourly purge of schema 98 too (`delete ... where expires_at <= now`, which knows no
-- reference), during a rolling deployment or after a rollback: its delete is refused (23514) and nothing is lost; the purge is
-- the first step of that clean-up on 98 (connections.ts), so the rest of that business's hourly clean-up waits for the next hour
-- too, and a 99 build removes the pick. The deletion role of the offboarding (crm_deleter, not a member of crm_app) and a superuser are not held: the offboarding
-- checks the references itself and clears the store after the tables.
create or replace function adresult.google_sign_in_delete_guard() returns trigger
  language plpgsql
  set search_path = pg_catalog
  as $$
begin
  if old.secret_ref is not null and pg_has_role(current_user, 'crm_app', 'member')
     and current_setting('is_superuser') = 'off' then
    raise exception 'a sign-in that names a secret goes after its secret' using errcode = '23514';
  end if;
  return old;
end
$$;
drop trigger if exists google_sign_in_delete_guard on adresult.google_sign_in;
create trigger google_sign_in_delete_guard before delete on adresult.google_sign_in
  for each row execute function adresult.google_sign_in_delete_guard();

grant update (used_at, secret_ref, pick_ended_at) on adresult.google_sign_in to crm_app;

-- ============================================================================================================================
-- 99 WHEN JOINED. SUPPORTED_SCHEMA {min: 99, latest: 99}: the sign-in, the pick, the hourly clean-up and the offboarding read
-- google_sign_in.secret_ref and pick_ended_at, which schema 98 does not have (42703 on 98).
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 99';

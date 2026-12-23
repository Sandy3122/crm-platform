--! Previous: sha1:1ea741d46537bc3733fc6efe0171476c1250ec98
--! Hash: sha1:bf021273f5b75352852cb2d1022679b4f7f73bad
--! Message: M12-09 remove sign-ins nobody uses any more

-- Write the migration here. Expand/contract only (PADR-025).

-- M12-09 (PADR-031, PADR-039, PADR-071): a sign-in nobody uses any more can be removed after its last clinic is deleted.
-- Expand only and re-runnable. An older release deletes from none of these tables, so nothing changes for it.
--  1. The role crm_identity_remover (made by the bootstrap) may delete from iam.identity and iam.identity_tenant, nothing else.
--  2. The address, the second factors and the passkey challenges go together with their identity (ON DELETE CASCADE), never alone.
--     The other foreign keys to iam.identity stay NO ACTION on purpose, and are what keeps a sign-in in use: a Membership in any
--     clinic, active or removed (so also an open invite and a session), an operator access request, a link to another
--     clinic, and a code request. PostgreSQL checks them past row level security and with a fresh view, so a row the role
--     cannot see, or one saved at the same moment, still stops the delete.
--  3. Two triggers, for every writer: only an e-mail sign-in is ever deleted (never an operator), and a link to a
--     clinic only when that clinic is deleted. The second reads platform.tenant as the caller, so under row level security the
--     role can do it only for the clinic in its own context.
-- iam.identity is read at every sign-in: give up loudly rather than queue behind a long transaction. The new foreign keys are
-- checked at once: these tables hold a few rows per member of staff.
set local lock_timeout = '5s';

do $role$
begin
  if not exists (select 1 from pg_roles where rolname = 'crm_identity_remover') then
    raise exception 'role crm_identity_remover is missing: run "npm run db:bootstrap" (in development "npm run setup:dev") before migrating';
  end if;
  execute format('grant connect on database %I to crm_identity_remover', current_database());
end
$role$;

create or replace function iam.identity_delete_guard() returns trigger
  language plpgsql
  set search_path = pg_catalog
as $$
begin
  if old.issuer <> 'crm-local' then
    raise exception 'only an e-mail sign-in identity can be removed' using errcode = '23514';
  end if;
  return old;
end
$$;
create or replace function iam.identity_tenant_delete_guard() returns trigger
  language plpgsql
  set search_path = pg_catalog
as $$
begin
  if not exists (select 1 from platform.tenant t where t.id = old.sign_in_tenant and t.state = 'deleted') then
    raise exception 'a sign-in link is removed only for a deleted tenant' using errcode = '23514';
  end if;
  return old;
end
$$;
revoke all on function iam.identity_delete_guard() from public;
revoke all on function iam.identity_tenant_delete_guard() from public;

-- The locks at once, so sign-ins wait once and briefly (at most lock_timeout per table), not again at every statement below.
-- iam.identity_email first and iam.identity_tenant last, the order in which an invite uses them (ensureIdentity): the other way
-- round the two could wait for each other.
lock table iam.identity_email, iam.identity_credential, iam.webauthn_challenge, iam.identity in access exclusive mode;

drop trigger if exists identity_tenant_delete_guard on iam.identity_tenant;
create trigger identity_tenant_delete_guard before delete on iam.identity_tenant
  for each row execute function iam.identity_tenant_delete_guard();

alter table iam.identity_email drop constraint if exists identity_email_identity_id_fkey;
alter table iam.identity_email add constraint identity_email_identity_id_fkey
  foreign key (identity_id) references iam.identity (id) on delete cascade;
alter table iam.identity_credential drop constraint if exists identity_credential_identity_id_fkey;
alter table iam.identity_credential add constraint identity_credential_identity_id_fkey
  foreign key (identity_id) references iam.identity (id) on delete cascade;
alter table iam.webauthn_challenge drop constraint if exists webauthn_challenge_identity_id_fkey;
alter table iam.webauthn_challenge add constraint webauthn_challenge_identity_id_fkey
  foreign key (identity_id) references iam.identity (id) on delete cascade;

drop trigger if exists identity_delete_guard on iam.identity;
create trigger identity_delete_guard before delete on iam.identity
  for each row execute function iam.identity_delete_guard();

grant usage on schema iam, platform to crm_identity_remover;
grant select (id, issuer), delete on iam.identity to crm_identity_remover;
grant select (identity_id, sign_in_tenant), delete on iam.identity_tenant to crm_identity_remover;
-- the policy tenant_self shows it only the clinic in its context
grant select (id, state) on platform.tenant to crm_identity_remover;

comment on table iam.identity_credential is
  'M10-04 (PADR-091): second-factor credentials of a global identity; platform-scoped, sealed secret; revoked, never deleted while the identity exists (M12-09)';

create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 79';

--! Previous: sha1:b2abc0db10b586bb537283568785156d8a4497b0
--! Hash: sha1:5048f946cc91f37677375445499384f4646926d0
--! Message: M17-15/18 sign-in block for staff users, operator invite expiry and the last active owner guard

-- Write the migration here. Expand/contract only (PADR-025).
--
-- M17-15 + M17-18 (PADR-102, the operator console's People and Our team). 102 WHEN COMMITTED.
--
--  1. iam.identity.sign_in_blocked_at: an operator can block a staff user's sign-in (People -> Block sign-in) and unblock
--     it. A time only (no reason text: the reason code and the ticket go to our activity log and the business's audit
--     row). Nullable, no default: adding it is a catalog change only (no rewrite, no backfill), and an older release
--     neither reads nor writes it. crm_app may update this one column and nothing else of iam.identity (still no update of
--     the issuer or the subject). The ONE session rule (activeMembership, every sign-in path) and the per-request session
--     check read it, so a blocked person gets no new session and a session made in a race stops at its next request.
--     A trigger lets only a platform transaction change it: under a tenant context (a business's own request) it is refused
--     (42501), so no business code can block or unblock a person who also works for other businesses.
--  2. The last active owner of the operator console cannot be disabled or demoted. The code checks it first with row locks
--     (src/platform/ops/operators.ts, an answer 409 last_owner); this row trigger holds every role and any later code: when
--     an ACTIVE OWNER loses that status (role no longer owner, or state no longer active), the update is refused (23514,
--     constraint operator_last_owner_guard, which the code maps to the same 409) unless ANOTHER active owner exists. Any
--     other update (an invited owner, a support operator) is untouched, so a console whose only owner is still invited can
--     still disable a support operator. It takes a transaction-level advisory lock, then locks the owner rows, so two owners
--     demoting each other at the same moment are serialised under read committed AND repeatable read (no write skew).
--  3. platform.operator.invited_at: when the invite was last sent (null = created_at). An invite works for 7 days; an owner
--     can send it again while the operator is still invited, which moves this time. crm_app may update it.
-- People reaches a person's businesses through iam.identity_tenant only. Every way a staff member is made writes that link
-- (an invite and create-tenant's e-mail admin both go through ensureIdentity), so nothing is backfilled here; a migration
-- could not anyway (it runs as crm_owner under FORCE row security with no tenant set: the rule of 000041 and 000063).
-- Expand only. The ALTERs take a short ACCESS EXCLUSIVE lock on iam.identity (read on every sign-in) and platform.operator:
-- give up loudly rather than queue behind a long transaction.
set local lock_timeout = '2s';

alter table iam.identity add column if not exists sign_in_blocked_at timestamptz;
comment on column iam.identity.sign_in_blocked_at is
  'M17-15/PADR-102: when an operator blocked this person''s sign-in; null = not blocked. A time only, never a reason text';
grant update (sign_in_blocked_at) on iam.identity to crm_app;

create or replace function iam.identity_block_platform_only() returns trigger
  language plpgsql
  set search_path = pg_catalog
  as $$
begin
  if platform.current_tenant_id() is not null then
    raise exception 'a sign-in block is set by the operator console only (not under a business)' using errcode = '42501';
  end if;
  return new;
end
$$;
drop trigger if exists identity_block_platform_only on iam.identity;
create trigger identity_block_platform_only before update of sign_in_blocked_at on iam.identity
  for each row when (old.sign_in_blocked_at is distinct from new.sign_in_blocked_at)
  execute function iam.identity_block_platform_only();

alter table platform.operator add column if not exists invited_at timestamptz;
comment on column platform.operator.invited_at is
  'M17-18/PADR-102: when the invite was last sent; null = created_at. An invite works for 7 days';
grant update (invited_at) on platform.operator to crm_app;

-- Code that changes an operator's role or state must call refuseLastActiveOwner (src/platform/ops/operators.ts) first;
-- this trigger is the backstop for any path that forgets.
drop trigger if exists operator_last_owner_guard on platform.operator;
create or replace function platform.operator_last_owner_guard() returns trigger
  language plpgsql
  set search_path = pg_catalog
  as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('ops:owners', 0));
  perform 1 from platform.operator where role = 'owner' for update;
  if not exists (
    select 1 from platform.operator where role = 'owner' and state = 'active' and id <> new.id
  ) then
    raise exception 'the last active owner of the operator console cannot be disabled or demoted'
      using errcode = '23514', constraint = 'operator_last_owner_guard';
  end if;
  return new;
end
$$;
create trigger operator_last_owner_guard before update of role, state on platform.operator
  for each row
  when (old.role = 'owner' and old.state = 'active' and (new.role <> 'owner' or new.state <> 'active'))
  execute function platform.operator_last_owner_guard();

-- 102 WHEN COMMITTED. SUPPORTED_SCHEMA {min: 102, latest: 102}: the session rule and the per-request session check read
-- iam.identity.sign_in_blocked_at, and the operator sign-in and Our team read platform.operator.invited_at, which schema
-- 101 does not have (42703 on 101).
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 102';

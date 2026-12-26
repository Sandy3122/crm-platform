-- Write the migration here. Expand/contract only (PADR-025).
--
-- M17-15 + M17-18 (PADR-102, the operator console's People and Our team). DRAFT: the number (first free 000101) and the
-- schema number are set at db:commit by the orchestrator (platform.schema_version() and SUPPORTED_SCHEMA move then).
--
--  1. iam.identity.sign_in_blocked_at: an operator can block a staff user's sign-in (People -> Block sign-in) and unblock
--     it. A time only (no reason text: the reason code and the ticket go to our activity log and the business's audit
--     row). Nullable, no default: adding it is a catalog change only (no rewrite, no backfill), and an older release
--     neither reads nor writes it. crm_app may update this one column and nothing else of iam.identity (still no update of
--     the issuer or the subject). The ONE session rule (activeMembership, every sign-in path) and the per-request session
--     check read it, so a blocked person gets no new session and a session made in a race stops at its next request.
--  2. The last active owner of the operator console cannot be disabled or demoted. The code checks it first with row locks
--     (src/platform/ops/operators.ts, an answer 409 last_owner); this trigger holds every role and any later code: after an
--     update of role or state, when owners exist and none of them is active, the update is refused (23514). It takes a
--     transaction-level advisory lock first, so two owners disabling each other at the same moment are serialised and the
--     second one sees the first one's change (each statement in plpgsql reads a fresh snapshot under read committed).
--     platform.operator is a handful of rows: the check is a scan of a tiny table on the rare update.
-- Expand only. The ALTER takes a short ACCESS EXCLUSIVE lock on iam.identity (read on every sign-in): give up loudly
-- rather than queue behind a long transaction.
set local lock_timeout = '5s';

alter table iam.identity add column if not exists sign_in_blocked_at timestamptz;
comment on column iam.identity.sign_in_blocked_at is
  'M17-15/PADR-102: when an operator blocked this person''s sign-in; null = not blocked. A time only, never a reason text';
grant update (sign_in_blocked_at) on iam.identity to crm_app;

create or replace function platform.operator_last_owner_guard() returns trigger
  language plpgsql
  set search_path = pg_catalog
  as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('ops:owners', 0));
  if exists (select 1 from platform.operator where role = 'owner')
     and not exists (select 1 from platform.operator where role = 'owner' and state = 'active') then
    raise exception 'the last active owner of the operator console cannot be disabled or demoted' using errcode = '23514';
  end if;
  return null;
end
$$;
drop trigger if exists operator_last_owner_guard on platform.operator;
create trigger operator_last_owner_guard after update of role, state on platform.operator
  for each statement execute function platform.operator_last_owner_guard();

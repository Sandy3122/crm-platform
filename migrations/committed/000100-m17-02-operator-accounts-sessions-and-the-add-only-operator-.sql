--! Previous: sha1:07c4e37a741fefd096bfd7acc9374fb264f217f5
--! Hash: sha1:0deb97298634fda237073be75e4c796e20931b03
--! Message: M17-02 operator accounts, sessions and the add-only operator activity log

-- Write the migration here. Expand/contract only (PADR-025).
--
-- M17-02 (PADR-102, the operator console): our own team's accounts, their server-side sessions and the activity log of
-- what they do. 100 WHEN COMMITTED. Three platform-scoped tables (no tenant_id, no row level security), the same shape and
-- reasoning as iam.identity_email and iam.identity_credential: an operator belongs to the platform, not to a business.
-- Read and written only through src/platform/ops (withPlatform); the application role crm_app is the only role with rights.
--
--  * platform.operator: one row per operator. identity_id ties it to a global identity (issuer crm-ops, subject = the
--    operator id), so the sign-in of M17-03 reuses iam.identity_credential for the authenticator code and the founder look
--    reuses the Membership machinery (PADR-023); no second credential table. The address is stored only sealed
--    (AES-256-GCM under the identity encryption key, the operator id as additional data) and found by an HMAC of its own
--    domain ('operator_email'), so an operator who is also staff of a business never collides with iam.identity_email's
--    unique hash. crm_app may change only the role, the state and when it was disabled; never the address or the identity.
--    A trigger holds the identity to issuer crm-ops and subject = the operator id. States: invited, active, disabled.
--  * platform.operator_session: the server-side session behind the cookie __Host-crm_ops_session. Only the HMAC of the
--    cookie's secret is stored, never the secret. expires_at is the 8-hour end; last_seen_at drives the 30-minute idle end;
--    step_up_at is the last authenticator code in THIS session (sensitive actions want one within 10 minutes). An ended
--    session stays ended (guard below).
--  * platform.operator_action: add-only. Who (operator id and the role they had), what (an action code), on which business
--    (an id, no foreign key: a refused action may name an id that does not exist), why (a reason code, a ticket), how it
--    ended (attempted first, then done, refused, failed or preview, with a short code), the founder look's length in
--    minutes, and when. The look's per-read log is a separate table (platform.operator_look_read, M17-17). Codes, ids and
--    times only, each CHECKed to its shape: no column can hold a name, an address or free text. crm_app may insert and
--    select; no role may update, delete or truncate (the grants, and a trigger that holds even the owner role).
-- Expand only: new tables that an older release neither reads nor writes. The foreign keys lock iam.identity briefly at
-- creation. Give up loudly rather than queue.
set local lock_timeout = '5s';

do $m17_02$
begin
  -- re-runnable: graphile-migrate applies current.sql again on every watch
  if to_regclass('platform.operator') is null then
    create table platform.operator (
      id                uuid primary key default uuidv7(),
      identity_id       uuid not null unique references iam.identity (id),
      issuer            text not null default 'crm-ops' check (issuer = 'crm-ops'),
      -- HMAC-SHA-256 of the normalised address under the identity HMAC key, label 'operator_email'
      email_hash        bytea not null unique check (octet_length(email_hash) = 32),
      -- 12-byte IV | 16-byte tag | ciphertext; opens only with this row's id as additional data
      email_ciphertext  bytea not null check (octet_length(email_ciphertext) > 28),
      role              text not null check (role in ('owner', 'support', 'billing')),
      -- invited: made by an owner from the panel, not signed in yet (M17-18); the bootstrap makes an active owner
      state             text not null default 'active' check (state in ('invited', 'active', 'disabled')),
      created_at        timestamptz not null,
      disabled_at       timestamptz,
      constraint operator_disabled_when check ((state = 'disabled') = (disabled_at is not null))
    );
    comment on table platform.operator is
      'M17-02/PADR-102: our own operators (owner, support, billing); platform-scoped; address sealed and found by HMAC only';
    grant select, insert on platform.operator to crm_app;
    grant update (role, state, disabled_at) on platform.operator to crm_app;
  end if;

  if to_regclass('platform.operator_session') is null then
    create table platform.operator_session (
      id            uuid primary key default uuidv7(),
      -- HMAC of the cookie's secret; never the secret
      token_hash    bytea not null unique check (octet_length(token_hash) = 32),
      operator_id   uuid not null references platform.operator (id),
      created_at    timestamptz not null,
      last_seen_at  timestamptz not null,
      expires_at    timestamptz not null,
      step_up_at    timestamptz,
      ended_at      timestamptz,
      end_reason    text check (end_reason in ('logout', 'idle', 'overall', 'disabled', 'revoked', 'role_changed',
                                               'factor_reset')),
      constraint operator_session_ends_after_start check (expires_at > created_at and last_seen_at >= created_at),
      constraint operator_session_end_has_reason check ((ended_at is null) = (end_reason is null))
    );
    -- "end every live session of this operator" (disable, reset) and the session list of one operator
    create index operator_session_live on platform.operator_session (operator_id) where ended_at is null;
    comment on table platform.operator_session is
      'M17-02/PADR-102: server-side operator sessions (cookie __Host-crm_ops_session); token HMAC only; an ended session stays ended';
    grant select, insert on platform.operator_session to crm_app;
    grant update (last_seen_at, step_up_at, ended_at, end_reason) on platform.operator_session to crm_app;
  end if;

  if to_regclass('platform.operator_action') is null then
    create table platform.operator_action (
      id              uuid primary key default uuidv7(),
      at              timestamptz not null,
      operator_id     uuid not null references platform.operator (id),
      operator_role   text not null check (operator_role in ('owner', 'support', 'billing')),
      action          text not null check (action ~ '^[a-z][a-z0-9_]{1,40}(\.[a-z][a-z0-9_]{1,40}){0,3}$'),
      business_id     uuid,
      reason_code     text check (reason_code ~ '^[a-z][a-z0-9_]{0,63}$'),
      ticket          text check (ticket ~ '^[A-Z]{2,10}-[0-9]{1,10}$'),
      -- PADR-102: an action inside one business writes an 'attempted' row first, then a row with its result (never an update)
      result          text not null check (result in ('attempted', 'done', 'refused', 'failed', 'preview')),
      result_code     text check (result_code ~ '^[a-z][a-z0-9_]{0,63}$'),
      correlation_id  uuid,
      -- PADR-102: the founder look's chosen length (60 to 480 minutes); null for every other action
      duration_minutes integer check (duration_minutes between 60 and 480),
      -- an 'attempted' row is joined to its result row by the correlation id
      constraint operator_action_attempt_correlated check (result <> 'attempted' or correlation_id is not null)
    );
    create index operator_action_at on platform.operator_action (at desc);
    create index operator_action_operator on platform.operator_action (operator_id, at desc);
    create index operator_action_business on platform.operator_action (business_id, at desc) where business_id is not null;
    comment on table platform.operator_action is
      'M17-02/PADR-102: add-only activity log of operator actions; codes, ids and times only, never personal data';
    grant select, insert on platform.operator_action to crm_app;
  end if;
end
$m17_02$ language plpgsql;

-- An ended session stays ended: once its end is written, no column of the row changes again (the grants allow the update;
-- this keeps it one-way, so a logged-out session cannot be revived or stamped by a later bug). A fixed search path: the function names only pg_catalog.
create or replace function platform.operator_session_guard() returns trigger
  language plpgsql
  set search_path = pg_catalog
  as $$
begin
  if old.ended_at is not null then
    raise exception 'an ended operator session stays ended' using errcode = '23514';
  end if;
  return new;
end
$$;
drop trigger if exists operator_session_guard on platform.operator_session;
create trigger operator_session_guard before update on platform.operator_session
  for each row execute function platform.operator_session_guard();

-- An operator's identity is its own crm-ops identity: issuer crm-ops and subject = the operator id, checked on every insert
-- and on any change of the identity column (crm_app cannot change it; this holds the owner role and later code too). So a
-- staff identity (crm-local or a staff issuer) can never become an operator, and an operator's sign-in never reaches a
-- business's Membership by accident. iam.identity is insert-only for crm_app, so the pair cannot change afterwards.
create or replace function platform.operator_identity_guard() returns trigger
  language plpgsql
  set search_path = pg_catalog
  as $$
begin
  if not exists (select 1 from iam.identity i
                  where i.id = new.identity_id and i.issuer = 'crm-ops' and i.subject = new.id::text) then
    raise exception 'an operator needs its own crm-ops identity (subject = the operator id)' using errcode = '23514';
  end if;
  return new;
end
$$;
drop trigger if exists operator_identity_guard on platform.operator;
create trigger operator_identity_guard before insert or update of identity_id, id on platform.operator
  for each row execute function platform.operator_identity_guard();

-- The activity log is add-only for every role, the owner role included (the grants already refuse crm_app with 42501; this
-- holds if a later grant is wrong). Removing entries would need a reviewed migration that drops these triggers.
create or replace function platform.operator_action_add_only() returns trigger
  language plpgsql
  set search_path = pg_catalog
  as $$
begin
  raise exception 'the operator activity log is add-only' using errcode = '23514';
end
$$;
drop trigger if exists operator_action_add_only on platform.operator_action;
create trigger operator_action_add_only before update or delete on platform.operator_action
  for each row execute function platform.operator_action_add_only();
drop trigger if exists operator_action_no_truncate on platform.operator_action;
create trigger operator_action_no_truncate before truncate on platform.operator_action
  for each statement execute function platform.operator_action_add_only();

-- ============================================================================================================================
-- 100 WHEN COMMITTED. SUPPORTED_SCHEMA {min: 100, latest: 100}: the operator sign-in, the ops routes and the bootstrap command
-- read and write platform.operator, operator_session and operator_action, which schema 99 does not have (42P01 on 99).
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 100';

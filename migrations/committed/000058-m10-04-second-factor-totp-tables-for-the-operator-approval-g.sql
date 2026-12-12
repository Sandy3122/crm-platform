--! Previous: sha1:b14acc35cd6aa1c78eb65ebbf0d3f76cfe20f2bb
--! Hash: sha1:f47c92e82ff24fbb35fede6a988867ae9485ee9a
--! Message: M10-04: second-factor (TOTP) tables for the operator-approval gate

-- Write the migration here. Expand/contract only (PADR-025).

-- M10-04 (PADR-091): a second factor (authenticator app, TOTP) for approving operator access. Expand only: one new
-- platform-scoped table and two nullable columns on iam.session; an older release ignores all three and keeps running.

-- lock_timeout is local to this migration's transaction and covers both blocks below (the foreign key in 1 locks
-- iam.identity, the ALTER in 2 locks iam.session): a queued lock gives up loudly after 5 s instead of blocking sign-in.
set local lock_timeout = '5s';

-- 1. iam.identity_credential: a person's second-factor credentials. Platform-scoped like iam.identity_email (no
--    tenant_id, no row level security): the factor belongs to the global identity (PADR-071 Decision 1), so one
--    enrolment works in every tenant the person belongs to. Read and written only through src/platform/identity, where
--    every query filters on identity_id (the only guard, so it is tested). The secret is sealed with AES-256-GCM under
--    its own key (PADR-041), the row id as additional data, so a ciphertext copied into another row does not open.
--    algorithm, digits and period are stored (fixed at sha1 / 6 / 30 today) so a later choice needs no migration.
--    last_accepted_step is the one-time acceptance mark (RFC 6238 section 5.2): a code is accepted only for a later step.
--    No DELETE grant: a credential is revoked, never removed (the audit trail names it).
do $m1004_credential$
begin
  -- re-runnable: graphile-migrate applies current.sql again on every watch
  if to_regclass('iam.identity_credential') is not null then return; end if;

  create table iam.identity_credential (
    id                  uuid primary key default uuidv7(),
    identity_id         uuid not null references iam.identity (id),
    -- 'totp' only today; a passkey (M10-04c) is one more value here, not a new table
    kind                text not null check (kind in ('totp')),
    status              text not null default 'pending' check (status in ('pending', 'active', 'revoked')),
    secret_ciphertext   bytea not null,
    algorithm           text not null default 'sha1' check (algorithm in ('sha1', 'sha256', 'sha512')),
    digits              integer not null default 6 check (digits between 6 and 8),
    period_seconds      integer not null default 30 check (period_seconds between 15 and 120),
    last_accepted_step  bigint not null default 0 check (last_accepted_step >= 0),
    created_at          timestamptz not null default now(),
    confirmed_at        timestamptz,
    revoked_at          timestamptz,
    -- a short code (`removed_by_user`, `reset_by_operator`): never free text
    revoked_reason      text check (revoked_reason is null or revoked_reason ~ '^[a-z][a-z0-9_]{0,63}$')
  );
  create index identity_credential_identity_idx on iam.identity_credential (identity_id, status);
  comment on table iam.identity_credential is
    'M10-04 (PADR-091): second-factor credentials of a global identity; platform-scoped, sealed secret, revoked never deleted';
  grant select, insert, update on iam.identity_credential to crm_app;
end
$m1004_credential$;

-- 2. iam.session: when THIS session last passed a second-factor check, and with which kind. Nullable, no backfill: an
--    existing session has no stamp, which fails closed (no recent verification). The table keeps its row level security
--    (enabled, forced, the standard policy), so one tenant's stamp never satisfies another tenant's session. The CHECK is
--    NOT VALID: every existing row is null, so no scan of iam.session under the ALTER's lock (new rows are still checked;
--    a later migration may VALIDATE it).
do $m1004_session_cols$
begin
  if not exists (select 1 from pg_attribute where attrelid = 'iam.session'::regclass
                  and attname = 'second_factor_verified_at' and not attisdropped) then
    alter table iam.session
      add column second_factor_verified_at timestamptz,
      add column second_factor_kind text,
      -- a table constraint, because only those can be NOT VALID (a column constraint cannot)
      add constraint session_second_factor_kind_check
        check (second_factor_kind is null or second_factor_kind in ('totp')) not valid;
    comment on column iam.session.second_factor_verified_at is
      'M10-04 (PADR-091): when this session last passed a second-factor check; null = never';
  end if;
end
$m1004_session_cols$;

-- M10-04: the schema this migration leaves behind, the next after 000057. SUPPORTED_SCHEMA {min: 58, latest: 58}: the
-- approval gate reads iam.session.second_factor_verified_at and iam.identity_credential, so this build fails on 57.
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 58';

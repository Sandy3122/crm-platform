--! Previous: sha1:782649d68cc2f3a79ed691178ac6302fdf719ba9
--! Hash: sha1:5c165bd4f11750714aa99132011e670f2ee4bf2e
--! Message: M10-04c: iam.webauthn_challenge, passkey columns on identity_credential

-- Write the migration here. Expand/contract only (PADR-025).

-- M10-04c (PADR-091): passkeys (WebAuthn) as a second factor. Expand only: nullable columns and wider CHECKs on
-- iam.identity_credential, a wider CHECK on iam.session.second_factor_kind, and one new platform-scoped table. An older
-- release keeps running: it never writes the new columns or the new table, it reads only kind 'totp' rows for its list,
-- its TOTP check skips a passkey row (a null secret does not open), and a 'passkey' stamp never satisfies its
-- ['totp'] sign-in policy (fails closed), while its approval gate reads only the stamp time (a passkey counts there too).

-- lock_timeout is local to this migration's transaction and covers every block below: a queued lock on
-- iam.identity_credential or iam.session gives up loudly after 5 s instead of blocking sign-in.
set local lock_timeout = '5s';

-- 1. iam.identity_credential: a passkey is one more kind in the same table (as 000058 planned), not a new table.
--    secret_ciphertext becomes nullable (a passkey has no secret; a TOTP row still always has one, now enforced by the
--    per-kind CHECK). credential_id is the authenticator's own id (unique across the platform: one authenticator, one
--    row); public_key is its COSE public key; sign_count the last counter it reported (refused only when it goes DOWN);
--    transports and aaguid are what the browser and the attestation said, kept for the "Add a passkey" list later.
--    The per-kind CHECK is added NOT VALID and validated at once in the same transaction: the table holds TOTP rows only,
--    every one of which already has a secret (the column was NOT NULL until this statement), so there is nothing to
--    backfill and the validation scan is over a few rows per person. The kind CHECK is replaced the same way.
do $m1004c_credential$
begin
  -- re-runnable: graphile-migrate applies current.sql again on every watch
  if exists (select 1 from pg_attribute where attrelid = 'iam.identity_credential'::regclass
              and attname = 'credential_id' and not attisdropped) then return; end if;

  alter table iam.identity_credential
    alter column secret_ciphertext drop not null,
    add column credential_id bytea,
    add column public_key bytea,
    add column sign_count bigint,
    add column transports text[],
    add column aaguid uuid,
    add constraint identity_credential_credential_id_key unique (credential_id),
    add constraint identity_credential_sign_count_check check (sign_count is null or sign_count >= 0),
    drop constraint identity_credential_kind_check;
  alter table iam.identity_credential
    add constraint identity_credential_kind_check check (kind in ('totp', 'passkey')) not valid,
    add constraint identity_credential_material_check check (
      (kind = 'totp' and secret_ciphertext is not null)
      or (kind = 'passkey' and credential_id is not null and public_key is not null and sign_count is not null)
    ) not valid;
  alter table iam.identity_credential validate constraint identity_credential_kind_check;
  alter table iam.identity_credential validate constraint identity_credential_material_check;
  comment on column iam.identity_credential.credential_id is
    'M10-04c (PADR-091): the WebAuthn credential id of a passkey row (unique); null for totp';
end
$m1004c_credential$;

-- 2. iam.session: a stamp may now be of kind 'passkey'. The CHECK stays NOT VALID like 000058's (every existing value
--    is null or 'totp', which the new CHECK also allows), so there is no scan of iam.session under the ALTER's lock.
do $m1004c_session_kind$
begin
  if exists (select 1 from pg_constraint where conrelid = 'iam.session'::regclass
              and conname = 'session_second_factor_kind_check'
              and pg_get_constraintdef(oid) like '%passkey%') then return; end if;
  alter table iam.session
    drop constraint session_second_factor_kind_check,
    add constraint session_second_factor_kind_check
      check (second_factor_kind is null or second_factor_kind in ('totp', 'passkey')) not valid;
end
$m1004c_session_kind$;

-- 3. iam.webauthn_challenge: the challenge between a passkey `options` call and its `verify`. Platform-scoped like
--    iam.identity_credential (no tenant_id, no row level security): it belongs to the global identity, and every query
--    filters on identity_id AND session_id (the session that opened it), so one session (or tenant) never finishes
--    another's. It is reached through the tenant transaction the route already runs in (never a nested withPlatform).
--    Consumed by ONE guarded update (used_at null and expires_at later than the platform clock, passed as a parameter),
--    so of two concurrent verifies exactly one wins and an expired challenge is never consumed. The lifetime is short
--    (the application uses 5 minutes; the CHECK caps it at 10). session_id has no foreign key: iam.session is a tenant
--    table under row level security, and this platform row must not depend on it. Used and expired rows are kept (no
--    DELETE grant; a later clean-up job is a low follow-up at this scale). The challenge bytes are random and single-use:
--    they are not a secret after use and are never logged or audited.
do $m1004c_challenge$
begin
  if to_regclass('iam.webauthn_challenge') is not null then return; end if;

  create table iam.webauthn_challenge (
    id           uuid primary key default uuidv7(),
    identity_id  uuid not null references iam.identity (id),
    session_id   uuid not null,
    challenge    bytea not null check (octet_length(challenge) between 16 and 64),
    purpose      text not null check (purpose in ('register', 'authenticate')),
    created_at   timestamptz not null,
    expires_at   timestamptz not null,
    used_at      timestamptz,
    constraint webauthn_challenge_lifetime_check
      check (expires_at > created_at and expires_at <= created_at + interval '10 minutes')
  );
  create index webauthn_challenge_lookup_idx
    on iam.webauthn_challenge (identity_id, session_id, purpose, challenge);
  comment on table iam.webauthn_challenge is
    'M10-04c (PADR-091): single-use WebAuthn challenges of a global identity, bound to the session that opened them; platform-scoped';
  grant select, insert, update on iam.webauthn_challenge to crm_app;
end
$m1004c_challenge$;

-- M10-04c: the schema this migration leaves behind, the next after 000061. Its own statement, outside the guarded blocks
-- above. SUPPORTED_SCHEMA {min: 62, latest: 62}: the passkey routes read and write iam.webauthn_challenge and the new
-- iam.identity_credential columns, so this build fails (42P01 / 42703) on schema 61.
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 62';

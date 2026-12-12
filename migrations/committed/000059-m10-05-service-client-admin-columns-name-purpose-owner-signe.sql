--! Previous: sha1:f47c92e82ff24fbb35fede6a988867ae9485ee9a
--! Hash: sha1:5836f2f9a509b6a1c714542b79d2cfb939591d05
--! Message: M10-05: service-client admin columns (name, purpose, owner, signed-assertion key, rotation overlap)

-- Write the migration here. Expand/contract only (PADR-025).

-- M10-05 (PADR-092 Decision 9): service-client admin. Expand only: new NULLABLE columns on iam.service_client (an older
-- release ignores them and keeps running; a row from before this change has no key and can never get a token). No new
-- table, so the table keeps exactly its one standard row level security policy. NOT NULL for name, purpose, owner and
-- the key comes in a later contract step, after every existing row has one or is disabled.

-- lock_timeout is local to this migration's transaction: the ALTER below locks iam.service_client (read on every bearer
-- request), so a queued lock gives up loudly after 5 s instead of blocking partner traffic.
set local lock_timeout = '5s';

do $m1005_service_client_cols$
begin
  -- re-runnable: graphile-migrate applies current.sql again on every watch
  if exists (
    select 1 from information_schema.columns
     where table_schema = 'iam' and table_name = 'service_client' and column_name = 'public_jwk'
  ) then return; end if;

  alter table iam.service_client
    add column name                    text,
    add column purpose                 text,
    add column owner_membership_id     uuid,
    -- at launch a client authenticates only by a signed assertion (RFC 7523); a hashed secret is a later value here
    add column auth_method             text not null default 'private_key_jwt',
    -- the registered PUBLIC key (a JWK) and its RFC 7638 thumbprint; the server never holds a client's private key
    add column public_jwk              jsonb,
    add column public_key_thumbprint   text,
    -- the key a rotation replaced, valid until previous_key_expires_at (24 hours after the rotation)
    add column previous_public_jwk     jsonb,
    add column previous_key_thumbprint text,
    add column previous_key_expires_at timestamptz,
    add column key_rotated_at          timestamptz,
    -- the ETag of the admin routes: every admin write adds one
    add column row_version             integer not null default 0,
    add constraint service_client_name_length check (name is null or char_length(name) between 1 and 100),
    add constraint service_client_purpose_length check (purpose is null or char_length(purpose) between 1 and 500),
    add constraint service_client_auth_method_check check (auth_method in ('private_key_jwt')),
    -- PADR-092 point 9: the previous key is all there or all absent
    add constraint service_client_previous_key_whole check (
      (previous_public_jwk is null and previous_key_thumbprint is null and previous_key_expires_at is null)
      or (previous_public_jwk is not null and previous_key_thumbprint is not null and previous_key_expires_at is not null)
    ),
    -- the owner is a Membership of the SAME tenant (membership_tenant_id_id_key, migration 000006)
    add constraint service_client_owner_fkey
      foreign key (tenant_id, owner_membership_id) references iam.membership (tenant_id, id);

  comment on column iam.service_client.public_jwk is
    'M10-05 (PADR-092): the client''s registered public JWK (no private members); null = a row from before M10-05, never gets a token';
  comment on column iam.service_client.previous_key_expires_at is
    'M10-05 (PADR-092): end of the 24-hour overlap of the key a rotation replaced';
end
$m1005_service_client_cols$;

-- M10-05: the schema this migration leaves behind, the next after 000058. SUPPORTED_SCHEMA {min: 59, latest: 59}: the
-- bearer check and the token endpoint read the new key columns, so this build fails (42703) on schema 58.
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 59';

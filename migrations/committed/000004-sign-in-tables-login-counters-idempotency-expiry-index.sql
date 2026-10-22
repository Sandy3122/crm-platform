--! Previous: sha1:18537f0345d1690a5e0967c63c4cfc57e09a9c3d
--! Hash: sha1:8509f5a55b997ff0de9d401af51dd9b17bfe190b
--! Message: sign-in tables, login counters, idempotency expiry index

-- Write the migration here. Expand/contract only (PADR-025).

-- S17-08: the idempotency clean-up finds a tenant's expired records by expiry (additive, no table rewrite).
create index if not exists idempotency_record_expires_idx
  on platform.idempotency_record (tenant_id, expires_at);


-- S17-09 (PADR-071): the platform's own e-mail one-time-code sign-in. Platform-scoped tables (no tenant_id,
-- like iam.identity): the person exists before a tenant is chosen. Only crm_app uses them. No plain e-mail,
-- code or address of a source is stored: lookups use an HMAC with a server key, the address itself is
-- encrypted (needed only to send mail).
create table if not exists iam.identity_email (
  identity_id       uuid primary key references iam.identity (id),
  email_hash        bytea not null unique,
  email_ciphertext  bytea not null,
  created_at        timestamptz not null default now()
);

-- Which tenants may be tried at sign-in. Only an index: authority is the Membership under the tenant's RLS,
-- checked when the session is created and on every request. A stale row cannot sign anybody in.
create table if not exists iam.identity_tenant (
  identity_id     uuid not null references iam.identity (id),
  sign_in_tenant  uuid not null references platform.tenant (id),
  created_at      timestamptz not null default now(),
  primary key (identity_id, sign_in_tenant)
);

-- One row per code issued. identity_id is null for an address we do not know: the row is written all the same
-- so that known and unknown addresses cost the same and answer the same.
create table if not exists iam.login_challenge (
  id            uuid primary key default uuidv7(),
  email_hash    bytea not null,
  identity_id   uuid references iam.identity (id),
  code_hash     bytea not null,
  created_at    timestamptz not null,
  expires_at    timestamptz not null,
  wrong_attempts integer not null default 0,
  consumed_at   timestamptz
);
create index if not exists login_challenge_lookup_idx on iam.login_challenge (email_hash, created_at desc);

-- Counters in PostgreSQL, not in memory: every API copy sees the same count.
create table if not exists iam.login_attempt (
  id        bigint generated always as identity primary key,
  kind      text not null check (kind in ('request', 'verify_failed')),
  scope     text not null check (scope in ('account', 'source')),
  key_hash  bytea not null,
  at        timestamptz not null
);
create index if not exists login_challenge_age_idx on iam.login_challenge (created_at);
create index if not exists login_attempt_age_idx on iam.login_attempt (at);
create index if not exists login_attempt_lookup_idx on iam.login_attempt (kind, scope, key_hash, at);

grant select, insert on iam.identity_email to crm_app;
grant select, insert on iam.identity_tenant to crm_app;
grant select, insert, update, delete on iam.login_challenge to crm_app;
grant select, insert, delete on iam.login_attempt to crm_app;

-- Every migration replaces this function with its own number (a test keeps it equal to the latest file).
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 4';

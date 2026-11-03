--! Previous: sha1:96c27317794bcb1d51b3c86d68295c938afcf80a
--! Hash: sha1:4a708cf965866cc06f249bbe5f89a632560b653b
--! Message: membership invite table, schema version 13

-- Write the migration here. Expand/contract only (PADR-025).

-- M1-16: staff invite e-mail (PADR-039, 071; closes A2 C3). An invite is a single-use link for one Membership.
-- The link is "i1.<tenant_id>.<secret>": the tenant part only selects the RLS context, the authority is the hash
-- of the secret found under that tenant. Only the hash is kept; no e-mail, name or address is stored here (the
-- address lives encrypted in iam.identity_email). Expand only: a new table, no change to existing ones.
-- Guarded so it can run again on a database that already has it (db:watch, then db:commit).
set local lock_timeout = '5s';

do $migration$
begin
  if to_regclass('iam.membership_invite') is not null then
    return;
  end if;

  create table iam.membership_invite (
    tenant_id      uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id             uuid primary key default uuidv7(),
    membership_id  uuid not null,
    token_hash     bytea not null check (octet_length(token_hash) = 32),
    invited_by     uuid,
    created_at     timestamptz not null,
    expires_at     timestamptz not null,
    used_at        timestamptz,
    voided_at      timestamptz,
    check (expires_at > created_at),
    unique (tenant_id, token_hash),
    -- composite keys: a foreign key check ignores RLS, so a plain id could point into another tenant
    foreign key (tenant_id, membership_id) references iam.membership (tenant_id, id),
    foreign key (tenant_id, invited_by) references iam.membership (tenant_id, id)
  );
  call platform.protect_tenant_table('iam.membership_invite');
  create index membership_invite_membership_idx on iam.membership_invite (tenant_id, membership_id);
end
$migration$;

-- select to find a link, insert to issue one; update only to mark it used or voided, so a link's hash, expiry
-- or Membership can never be rewritten; never delete (the audit trail). Repeatable as written.
revoke update on iam.membership_invite from crm_app;
grant select, insert on iam.membership_invite to crm_app;
grant update (used_at, voided_at) on iam.membership_invite to crm_app;

create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 13';

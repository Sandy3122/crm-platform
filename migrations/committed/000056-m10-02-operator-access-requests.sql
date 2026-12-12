--! Previous: sha1:d76447782a475d1224e7c5813449cd9c6ef07214
--! Hash: sha1:d04384e4c9ff76a76fefeba209e42d70e23aed23
--! Message: M10-02: operator access requests

-- Write the migration here. Expand/contract only (PADR-025).

-- M10-02 (PADR-023): operator access requests. A platform operator asks for time-limited, read-only access to ONE
-- tenant (through the ops tool, never an HTTP route); a tenant admin approves, denies or revokes it. Expand only:
-- one new table and one new check on iam.membership.

-- 1. iam.operator_access_request: one row per request, kept for the tenant's own view of who had access and when.
--    * reason_code and ticket_code are short codes (never a name, an e-mail address or free text): the audit log and
--      the tenant's list carry them. ticket_code has the support-ticket shape `ABC-123` (2-10 capitals, a hyphen, 1-10
--      digits), so a bare phone number or an address cannot pass as one.
--    * requested_minutes: 1..480 (the 8-hour hard cap); expires_at is set on approval, at most 8 hours after the
--      decision and strictly after it. "Expired" is not a status: it is derived at read time from expires_at.
--    * the shape of each status is fixed: a pending row has no decision, no expiry, no Membership; a denied row has a
--      decision only; an approved row has decision, expiry and Membership; a revoked row adds revoked_at.
--    * crm_app cannot delete a request and updates only the decision columns.
do $operator_access$
begin
  if to_regclass('iam.operator_access_request') is not null then
    return;
  end if;

  create table iam.operator_access_request (
    tenant_id         uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id                uuid not null default uuidv7(),
    requested_by      uuid not null references iam.identity (id),
    reason_code       text not null check (reason_code ~ '^[a-z][a-z0-9_]{0,63}$'),
    ticket_code       text not null check (ticket_code ~ '^[A-Z]{2,10}-[0-9]{1,10}$'),
    requested_minutes integer not null default 120 check (requested_minutes between 1 and 480),
    status            text not null default 'pending' check (status in ('pending', 'approved', 'denied', 'revoked')),
    membership_id     uuid,
    decided_by        uuid,
    decided_at        timestamptz,
    expires_at        timestamptz,
    revoked_at        timestamptz,
    created_at        timestamptz not null default now(),
    primary key (tenant_id, id),
    foreign key (tenant_id, membership_id) references iam.membership (tenant_id, id),
    foreign key (tenant_id, decided_by) references iam.membership (tenant_id, id),
    constraint operator_access_request_expiry_after_decision check (decided_at < expires_at),
    constraint operator_access_request_expiry_cap check (expires_at <= decided_at + interval '8 hours'),
    constraint operator_access_request_status_shape check (
      case status
        when 'pending' then decided_at is null and decided_by is null and expires_at is null
                            and membership_id is null and revoked_at is null
        when 'denied' then decided_at is not null and decided_by is not null and expires_at is null
                           and membership_id is null and revoked_at is null
        when 'approved' then decided_at is not null and decided_by is not null and expires_at is not null
                             and membership_id is not null and revoked_at is null
        when 'revoked' then decided_at is not null and decided_by is not null and expires_at is not null
                            and membership_id is not null and revoked_at is not null
      end
    )
  );
  create index operator_access_request_created_idx on iam.operator_access_request (tenant_id, created_at desc, id desc);
  create index operator_access_request_membership_idx on iam.operator_access_request (tenant_id, membership_id)
    where membership_id is not null;
  call platform.protect_tenant_table('iam.operator_access_request');
end
$operator_access$;

revoke all on iam.operator_access_request from crm_app;
grant select, insert on iam.operator_access_request to crm_app;
grant update (status, membership_id, decided_by, decided_at, expires_at, revoked_at)
  on iam.operator_access_request to crm_app;

-- 2. An operator-kind Membership always has an end date (PADR-023: operator access is time-limited by design).
--    Checked before this migration: no operator-kind Membership exists (no code path created one before M10-02), so
--    validating in the same transaction is instant; a row without an end date would make the validation fail loudly
--    rather than be skipped. lock_timeout is local to this transaction (migration-reviewer finding): iam.membership
--    is read on every authenticated request, so if this ever queued behind a long transaction it must give up
--    loudly rather than block every request in the system.
do $operator_expires$
begin
  set local lock_timeout = '5s';
  if not exists (select 1 from pg_constraint where conrelid = 'iam.membership'::regclass
                  and conname = 'membership_operator_expires_check') then
    alter table iam.membership add constraint membership_operator_expires_check
      check (kind <> 'operator' or expires_at is not null) not valid;
    alter table iam.membership validate constraint membership_operator_expires_check;
  end if;
end
$operator_expires$;

-- M10-02: the schema this migration leaves behind, the next after 000055. Its own statement.
-- SUPPORTED_SCHEMA {min: 56, latest: 56}: operator-access routes need iam.operator_access_request to exist.
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 56';

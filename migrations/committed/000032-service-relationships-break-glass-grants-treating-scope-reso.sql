--! Previous: sha1:75b582dda3ec8a6af6acce8d31b10727ab3f77ef
--! Hash: sha1:c810f53403a6eba266a908097b1457431739b397
--! Message: service relationships, break-glass grants, treating scope, Resource-to-Membership link

-- Write the migration here. Expand/contract only (PADR-025).

-- M2-08 and M2-09 (one migration for both tasks): the service relationship projection and the treating-doctor scope
-- (PADR-033, 040), and break-glass access (PADR-007). Expand only: new tables, nullable or defaulted columns, a wider
-- CHECK. Nothing reads any of it in a running release. Guarded so it can run again (db:watch, then db:commit).
set local lock_timeout = '5s';

-- 1. iam.service_relationship: "this doctor (a Resource) treats this Contact" (PADR-033). Owned by Identity & Access,
--    DERIVED data: rebuilt on demand and after a restore, so nothing here is a source of truth.
--    * source 'booking_derived' is written by the projector from bookings; 'staff_assigned' has the same shape and the
--      same read, no route writes it yet.
--    * valid_until is compared at ACCESS time (valid_until > clock.now()); there is no expiry job. null = no end.
--    * contact_id has no foreign key: Contacts are never deleted (erasure anonymises them), and the erasure hook
--      removes their rows; the booking tables refer to Contacts the same way.
--    * no personal data: ids, a source code and two instants.
do $relationship$
begin
  if to_regclass('iam.service_relationship') is not null then
    return;
  end if;

  create table iam.service_relationship (
    tenant_id    uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id           uuid not null default uuidv7(),
    resource_id  uuid not null,
    contact_id   uuid not null,
    source       text not null check (source in ('booking_derived', 'staff_assigned')),
    valid_from   timestamptz not null,
    valid_until  timestamptz,
    primary key (tenant_id, id),
    unique (tenant_id, resource_id, contact_id, source),
    foreign key (tenant_id, resource_id) references platform.bookable_resource (tenant_id, id)
  );
  create index service_relationship_contact_idx on iam.service_relationship (tenant_id, contact_id);
  call platform.protect_tenant_table('iam.service_relationship');
end
$relationship$;

revoke all on iam.service_relationship from crm_app;
-- the projector inserts, moves the two instants and deletes pairs that no longer have history; nothing else changes
grant select, insert, delete on iam.service_relationship to crm_app;
grant update (valid_from, valid_until) on iam.service_relationship to crm_app;

-- 2. iam.break_glass_grant: time-limited, reasoned access to ONE Contact the grantee does not treat (PADR-007, 033).
--    * `note` is staff-entered free text (1..300): never in logs, audit, the feed or an answer of the API.
--    * created_at and expires_at come from the platform clock (the application passes both); expires_at is compared at
--      access time.
--    * crm_app cannot delete a grant, and updates only three columns: `revoked_at` (end it early), `last_alerted_at`
--      (one alert per grant per 10 minutes) and `note`, which only the erasure hook of a Contact uses: it replaces the
--      note with a fixed marker and revokes the grants (the free text about a person must not outlive the person). The
--      rows stay: ids, codes and times back the audit trail.
do $break_glass$
begin
  if to_regclass('iam.break_glass_grant') is not null then
    return;
  end if;

  create table iam.break_glass_grant (
    tenant_id       uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id              uuid not null default uuidv7(),
    membership_id   uuid not null,
    contact_id      uuid not null,
    reason_code     text not null check (reason_code in ('emergency', 'covering_colleague', 'referral', 'other')),
    note            text not null check (length(note) between 1 and 300),
    created_at      timestamptz not null default now(),
    expires_at      timestamptz not null,
    revoked_at      timestamptz,
    last_alerted_at timestamptz,
    primary key (tenant_id, id),
    check (expires_at > created_at),
    foreign key (tenant_id, membership_id) references iam.membership (tenant_id, id)
  );
  create index break_glass_grant_member_idx on iam.break_glass_grant (tenant_id, membership_id, expires_at);
  create index break_glass_grant_contact_idx on iam.break_glass_grant (tenant_id, contact_id);
  call platform.protect_tenant_table('iam.break_glass_grant');
end
$break_glass$;

revoke all on iam.break_glass_grant from crm_app;
grant select, insert on iam.break_glass_grant to crm_app;
grant update (revoked_at, last_alerted_at, note) on iam.break_glass_grant to crm_app;

-- 3. Follow-ups the reviewers asked for on 000031.
--    (a) nothing updates iam.role except a rename, so crm_app may only change `name` (is_system can never be set or
--        cleared by the application);
--    (b) a tenant has at most one system role (the Tenant admin role): the bootstrap can never create a second one.
revoke update on iam.role from crm_app;
grant update (name) on iam.role to crm_app;
create unique index if not exists role_one_system on iam.role (tenant_id) where is_system;

-- 4. The Resource table. A Resource that is a person is linked to a Membership, or explicitly marked "no CRM
--    user" (PADR-033): without either, a doctor's patients cannot be found and nobody finds out, so the setup check
--    lists such Resources. Constant default: metadata only, no table rewrite. The constraints are added NOT VALID and
--    validated in the same transaction: the Resource table is small (a few rows per tenant) and no production tenant
--    exists yet, so the short lock matters little; with a large table, validate in a later migration.
alter table platform.bookable_resource add column if not exists membership_id uuid;
alter table platform.bookable_resource add column if not exists no_crm_user boolean not null default false;
do $resource$
begin
  if not exists (select 1 from pg_constraint where conrelid = 'platform.bookable_resource'::regclass
                  and conname = 'bookable_resource_not_both_check') then
    alter table platform.bookable_resource add constraint bookable_resource_not_both_check
      check (not (membership_id is not null and no_crm_user)) not valid;
    alter table platform.bookable_resource validate constraint bookable_resource_not_both_check;
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'platform.bookable_resource'::regclass
                  and conname = 'bookable_resource_membership_fk') then
    alter table platform.bookable_resource add constraint bookable_resource_membership_fk
      foreign key (tenant_id, membership_id) references iam.membership (tenant_id, id) not valid;
    alter table platform.bookable_resource validate constraint bookable_resource_membership_fk;
  end if;
end
$resource$;
create unique index if not exists bookable_resource_membership_uq
  on platform.bookable_resource (tenant_id, membership_id) where membership_id is not null;

-- 5. (last: ACCESS EXCLUSIVE on iam.role_assignment, which every request reads, is held for the shortest time)
--    The scope type `treating_doctor` becomes assignable (PADR-040). It has no Location: the existing second check
--    `(scope_type = 'location') = (location_id is not null)` already makes location_id null for it.
do $scope$
begin
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'iam.role_assignment'::regclass
       and conname = 'role_assignment_scope_type_check'
       and pg_get_constraintdef(oid) like '%treating_doctor%'
  ) then
    alter table iam.role_assignment drop constraint if exists role_assignment_scope_type_check;
    alter table iam.role_assignment add constraint role_assignment_scope_type_check
      check (scope_type in ('tenant', 'location', 'treating_doctor')) not valid;
    alter table iam.role_assignment validate constraint role_assignment_scope_type_check;
  end if;
end
$scope$;

create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 32';

--! Previous: sha1:86dbe64274fea52169e41e309f696456f8777f55
--! Hash: sha1:ac5098acf3e2241a371a51df7d8faf976c63aedd
--! Message: M11-06 billing: bundles, invoices, payments and renewal notices (PADR-097)

-- Write the migration here. Expand/contract only (PADR-025).

-- M11-06 (PADR-097, PADR-066, PADR-031): billing with the manual adapter. Expand only: three new tenant tables and one
-- sequence; an older release never reads them.
--
-- 1. platform.tenant_bundle: a bundle the operator recorded (3, 6 or 12 months by a check; ends_on = starts_on + term,
--    by a check too; the recorded payment state). No card data, by any path (PADR-097 point 1).
-- 2. platform.tenant_invoice: the CRM's own invoice record for a bundle. `number` comes from ONE platform-wide sequence
--    (platform.invoice_number_seq), taken inside the issuing transaction, so a number is never reused (a rolled-back
--    transaction leaves a gap, never a repeat); unique (tenant_id, number). Amount in integer minor units, ISO 4217
--    currency code. Invoice records survive offboarding (PADR-097 point 8): M11-14 handles that; nothing here deletes.
-- 3. Corrections are new entries (append only): a correction row names the row it replaces in `replaces_id` (same
--    tenant, by a composite foreign key; each row is replaced at most once, by a unique key). A replaced row is never
--    updated: readers treat it as void. The provisioning role cannot read tenant data, so it could not target an UPDATE
--    anyway (an UPDATE's WHERE needs SELECT).
-- 4. platform.billing_notice: the renewal reminder dedupe, one row per (bundle, offset in days), written by the daily
--    sweep (crm_app) in the transaction that queues the reminder; the primary key makes a second sweep send nothing.
-- 5. platform.tenant_bundle_payment: a later payment of an unpaid bundle (below).
-- Grants: crm_app SELECT only on bundles, invoices and payments (SELECT, INSERT on the notice dedupe); crm_provisioner INSERT
-- only (no SELECT, UPDATE or DELETE) and USAGE on the sequence; its audit_log INSERT exists since 000063.
-- `recorded_by` is an operator handle (a short code), never a name or an e-mail address.
do $m1106_billing$
begin
  -- re-runnable: graphile-migrate applies current.sql again on every watch
  if to_regclass('platform.billing_notice') is not null then return; end if;

  set local lock_timeout = '5s';
  create sequence platform.invoice_number_seq as bigint minvalue 1 start with 1 no cycle;

  create table platform.tenant_bundle (
    tenant_id      uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id             uuid not null default uuidv7(),
    term_months    integer not null check (term_months in (3, 6, 12)),
    starts_on      date not null,
    ends_on        date not null,
    payment_state  text not null check (payment_state in ('recorded_paid', 'recorded_unpaid', 'void')),
    replaces_id    uuid,
    recorded_at    timestamptz not null,
    recorded_by    text not null check (recorded_by ~ '^[A-Za-z0-9_.:-]{1,64}$'),
    primary key (tenant_id, id),
    constraint tenant_bundle_term_end check (ends_on = (starts_on + make_interval(months => term_months))::date),
    constraint tenant_bundle_replaces_once unique (tenant_id, replaces_id),
    -- composite: a foreign key check ignores row security, so a plain id could point into another tenant
    foreign key (tenant_id, replaces_id) references platform.tenant_bundle (tenant_id, id)
  );
  comment on table platform.tenant_bundle is
    'M11-06/PADR-097: a bundle the operator recorded (manual adapter). Append only: a correction is a new row naming the replaced one in replaces_id. No card data. recorded_by is an operator handle.';
  call platform.protect_tenant_table('platform.tenant_bundle');
  create index tenant_bundle_ends_idx on platform.tenant_bundle (tenant_id, ends_on);

  create table platform.tenant_invoice (
    tenant_id     uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id            uuid not null default uuidv7(),
    number        bigint not null check (number > 0),
    bundle_id     uuid not null,
    period_start  date not null,
    period_end    date not null,
    amount_minor  bigint not null check (amount_minor >= 0),
    currency      text not null check (currency ~ '^[A-Z]{3}$'),
    state         text not null check (state in ('issued', 'void')),
    issued_at     timestamptz not null,
    replaces_id   uuid,
    primary key (tenant_id, id),
    constraint tenant_invoice_number_unique unique (tenant_id, number),
    constraint tenant_invoice_one_per_bundle unique (tenant_id, bundle_id),
    constraint tenant_invoice_replaces_once unique (tenant_id, replaces_id),
    constraint tenant_invoice_period check (period_end > period_start),
    foreign key (tenant_id, bundle_id) references platform.tenant_bundle (tenant_id, id),
    foreign key (tenant_id, replaces_id) references platform.tenant_invoice (tenant_id, id)
  );
  comment on table platform.tenant_invoice is
    'M11-06/PADR-097: the CRM''s own invoice record. number from platform.invoice_number_seq (never reused); amount in minor units as recorded by the operator. Append only: a correction is a new row naming the replaced one. Kept after offboarding (M11-14).';
  call platform.protect_tenant_table('platform.tenant_invoice');

  create table platform.billing_notice (
    tenant_id    uuid not null default platform.current_tenant_id() references platform.tenant (id),
    bundle_id    uuid not null,
    offset_days  integer not null check (offset_days between 1 and 366),
    sent_on      date not null,
    primary key (tenant_id, bundle_id, offset_days),
    foreign key (tenant_id, bundle_id) references platform.tenant_bundle (tenant_id, id)
  );
  comment on table platform.billing_notice is
    'M11-06/PADR-097: renewal reminders sent, once per (bundle, days before the end); ids, a number and a date only.';
  call platform.protect_tenant_table('platform.billing_notice');
end
$m1106_billing$;

-- A row never replaces itself (a self-reference would read as void and replaced at once). Its own guarded step, so it is
-- added once on any database; the tables are new and empty here, so the check is instant.
do $m1106_not_self$
begin
  if not exists (select 1 from pg_constraint where conname = 'tenant_bundle_not_self'
                   and conrelid = 'platform.tenant_bundle'::regclass) then
    alter table platform.tenant_bundle
      add constraint tenant_bundle_not_self check (replaces_id is distinct from id);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'tenant_invoice_not_self'
                   and conrelid = 'platform.tenant_invoice'::regclass) then
    alter table platform.tenant_invoice
      add constraint tenant_invoice_not_self check (replaces_id is distinct from id);
  end if;
end
$m1106_not_self$;

-- 5. platform.tenant_bundle_payment: the payment of a bundle recorded unpaid, recorded later by the operator. Append
--    only, one per bundle (unique). Readers derive the bundle's payment state from it (recorded_paid when a row
--    exists), so a payment never re-issues the invoice and never updates the bundle. Same grants as the bundle.
do $m1106_payment$
begin
  if to_regclass('platform.tenant_bundle_payment') is not null then return; end if;

  set local lock_timeout = '5s';
  create table platform.tenant_bundle_payment (
    tenant_id    uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id           uuid not null default uuidv7(),
    bundle_id    uuid not null,
    recorded_at  timestamptz not null,
    recorded_by  text not null check (recorded_by ~ '^[A-Za-z0-9_.:-]{1,64}$'),
    primary key (tenant_id, id),
    constraint tenant_bundle_payment_once unique (tenant_id, bundle_id),
    foreign key (tenant_id, bundle_id) references platform.tenant_bundle (tenant_id, id)
  );
  comment on table platform.tenant_bundle_payment is
    'M11-06/PADR-097: the recorded payment of a bundle recorded unpaid (manual adapter); append only, one per bundle. recorded_by is an operator handle.';
  call platform.protect_tenant_table('platform.tenant_bundle_payment');
end
$m1106_payment$;

-- Grants, repeatable as written (revoke then grant).
revoke all on platform.tenant_bundle, platform.tenant_invoice, platform.billing_notice, platform.tenant_bundle_payment
  from crm_app, crm_provisioner;
revoke all on sequence platform.invoice_number_seq from crm_app, crm_provisioner;
grant select on platform.tenant_bundle, platform.tenant_invoice, platform.tenant_bundle_payment to crm_app;
grant select, insert on platform.billing_notice to crm_app;
-- the operator command (tools/ops/record-bundle.ts) writes as the provisioning role: insert only, never reads
grant insert on platform.tenant_bundle, platform.tenant_invoice, platform.tenant_bundle_payment to crm_provisioner;
grant usage on sequence platform.invoice_number_seq to crm_provisioner;

-- M11-06: the schema this migration leaves behind, the next after 000064. SUPPORTED_SCHEMA {min: 65, latest: 65}: the
-- daily renewal sweep and GET /v1/billing read platform.tenant_bundle, so this build fails (42P01) on schema 64.
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 65';

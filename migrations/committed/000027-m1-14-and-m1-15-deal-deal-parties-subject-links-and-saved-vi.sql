--! Previous: sha1:876b0b46185307f690595719acebc961aa58f012
--! Hash: sha1:afa1d1753fd5129b50f80d1bff810468a47e98b8
--! Message: M1-14 and M1-15: Deal/Deal Parties/subject links and saved views (schema 27)

-- Write the migration here. Expand/contract only (PADR-025).

-- M1-14: Deal, Deal Parties, subject links (PADR-014 amendments A and B, 05a:423/424; PADR-017 Stage 04, 05a:536;
-- R-004 follow-up note docs/decisions/R-004-followup_deal_party_models.md). New schema "deal" with three new tenant
-- tables, and ONE additive change to an existing table (expand only: nothing renamed, dropped or retyped):
--  * inquiry.inquiry gets a second unique constraint (tenant_id, id, contact_id) beside its primary key. It exists
--    only so deal.deal can point at "this Inquiry AND its Contact" with one composite foreign key.
--  * deal.deal: one Deal from one Inquiry. primary_contact_id IS the Inquiry's Contact, enforced by the composite
--    foreign key (tenant_id, inquiry_id, primary_contact_id) -> inquiry.inquiry (tenant_id, id, contact_id)
--    ON UPDATE CASCADE: when a Contact merge moves the Inquiry to the survivor, PostgreSQL re-points every Deal of
--    that Inquiry in the same statement, so a Deal's primary can never drift from its Inquiry's Contact.
--    The outcome is open/won/lost with a plain lost-reason CODE (no stage table, no lookup list in M1).
--  * deal.deal_party: the other people (Contact) and organizations (Company) on a Deal, each with a tenant-managed
--    role code (plain T, never T->P: no category column) and a platform-defined visibility code. The primary Contact
--    is never a party row: a CHECK cannot read another row, so the command enforces that (deal_party_is_primary).
--  * deal.subject_link: a generic link from a Deal to a vertical-owned subject (type code + opaque id). No foreign
--    key to the subject is possible; the owning vertical's validator (registered at the composition root) checks it.
-- Guarded so it can run again on a database that already has it (db:watch, then db:commit).
set local lock_timeout = '5s';

do $inquiry$
begin
  if not exists (select 1 from pg_constraint where conname = 'inquiry_contact_uq'
                  and conrelid = 'inquiry.inquiry'::regclass) then
    alter table inquiry.inquiry add constraint inquiry_contact_uq unique (tenant_id, id, contact_id);
  end if;
end
$inquiry$;

comment on constraint inquiry_contact_uq on inquiry.inquiry is
  'required by deal.deal_inquiry_contact_fk (ON UPDATE CASCADE); never drop';

do $migration$
begin
  if to_regclass('deal.deal') is not null then
    return;
  end if;

  create schema if not exists deal;

  create table deal.deal (
    tenant_id               uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id                      uuid default uuidv7(),
    inquiry_id              uuid not null,
    primary_contact_id      uuid not null,
    location_id             uuid not null,
    amount_minor            bigint not null check (amount_minor >= 0),
    currency                text not null check (currency ~ '^[A-Z]{3}$'),
    outcome                 text not null default 'open' check (outcome in ('open', 'won', 'lost')),
    closed_at               timestamptz,
    outcome_reason          text check (outcome_reason in ('explicit', 'automation')),
    lost_reason             text check (lost_reason ~ '^[a-z][a-z0-9_.:-]{0,63}$'),
    assignee_membership_id  uuid,
    custom_values           jsonb not null default '{}'::jsonb
                            check (jsonb_typeof(custom_values) = 'object' and octet_length(custom_values::text) <= 16000),
    version                 integer not null default 1 check (version >= 1),
    created_at              timestamptz not null,
    updated_at              timestamptz not null,
    primary key (tenant_id, id),
    constraint deal_closed_iff_not_open check ((outcome = 'open') = (closed_at is null)),
    constraint deal_lost_has_reason check (outcome <> 'lost' or lost_reason is not null),
    constraint deal_explicit_lost_has_lost_reason
      check (outcome_reason is distinct from 'explicit' or outcome <> 'lost' or lost_reason is not null),
    constraint deal_open_has_no_reason check (outcome <> 'open' or (outcome_reason is null and lost_reason is null)),
    constraint deal_only_lost_has_lost_reason check (outcome = 'lost' or lost_reason is null),
    -- exactly one primary Contact, the Inquiry's own: a Contact merge re-points it through this key (see above).
    -- Composite keys everywhere: a foreign key check ignores RLS, so a plain id could point into another tenant.
    constraint deal_inquiry_contact_fk foreign key (tenant_id, inquiry_id, primary_contact_id)
      references inquiry.inquiry (tenant_id, id, contact_id) on update cascade,
    foreign key (tenant_id, primary_contact_id) references contact.contact (tenant_id, id),
    foreign key (tenant_id, location_id) references platform.location (tenant_id, id),
    foreign key (tenant_id, assignee_membership_id) references iam.membership (tenant_id, id)
  );
  call platform.protect_tenant_table('deal.deal');
  -- the cascade looks Deals up by (tenant_id, inquiry_id, primary_contact_id): this index serves it and the joins
  create index deal_inquiry_idx on deal.deal (tenant_id, inquiry_id, primary_contact_id);
  create index deal_contact_idx on deal.deal (tenant_id, primary_contact_id);
  create index deal_location_idx on deal.deal (tenant_id, location_id);
  create index deal_assignee_idx on deal.deal (tenant_id, assignee_membership_id)
    where assignee_membership_id is not null;
  create index deal_open_idx on deal.deal (tenant_id, outcome) where outcome = 'open';

  create table deal.deal_party (
    tenant_id    uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id           uuid default uuidv7(),
    deal_id      uuid not null,
    contact_id   uuid,
    company_id   uuid,
    role         text not null check (role ~ '^[a-z][a-z0-9_.:-]{0,63}$'),
    visibility   text not null default 'none' check (visibility in ('none', 'own_data_only')),
    created_at   timestamptz not null,
    primary key (tenant_id, id),
    constraint deal_party_one_target check (num_nonnulls(contact_id, company_id) = 1),
    -- a plain UNIQUE never fires here (one of the two id columns is always null); NULLS NOT DISTINCT makes it fire
    constraint deal_party_uq unique nulls not distinct (tenant_id, deal_id, contact_id, company_id, role),
    foreign key (tenant_id, deal_id) references deal.deal (tenant_id, id),
    foreign key (tenant_id, contact_id) references contact.contact (tenant_id, id),
    foreign key (tenant_id, company_id) references company.company (tenant_id, id)
  );
  call platform.protect_tenant_table('deal.deal_party');
  create index deal_party_contact_idx on deal.deal_party (tenant_id, contact_id) where contact_id is not null;
  create index deal_party_company_idx on deal.deal_party (tenant_id, company_id) where company_id is not null;

  create table deal.subject_link (
    tenant_id     uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id            uuid default uuidv7(),
    deal_id       uuid not null,
    subject_type  text not null check (subject_type ~ '^[a-z][a-z0-9_.:-]{0,63}$'),
    -- opaque to the core: no foreign key is possible (vertical-owned subject, PADR-014 amendment B)
    subject_id    uuid not null,
    role          text not null check (role ~ '^[a-z][a-z0-9_.:-]{0,63}$'),
    created_at    timestamptz not null,
    primary key (tenant_id, id),
    constraint subject_link_uq unique (tenant_id, deal_id, subject_type, subject_id, role),
    foreign key (tenant_id, deal_id) references deal.deal (tenant_id, id)
  );
  call platform.protect_tenant_table('deal.subject_link');
  create index subject_link_subject_idx on deal.subject_link (tenant_id, subject_type, subject_id);
end
$migration$;

-- Repeatable as written (the schema grant is outside the guard on purpose). id, tenant, inquiry_id,
-- primary_contact_id and created_at are set once (no column grant): primary_contact_id only ever changes through the
-- ON UPDATE CASCADE above, which PostgreSQL runs as the table owner. A party row is removed, not soft-stated; a
-- subject link has no state to change.
grant usage on schema deal to crm_app;
revoke all on deal.deal, deal.deal_party, deal.subject_link from crm_app;
grant select, insert on deal.deal to crm_app;
grant update (location_id, amount_minor, currency, outcome, closed_at, outcome_reason, lost_reason,
  assignee_membership_id, custom_values, version, updated_at) on deal.deal to crm_app;
grant select, insert, delete on deal.deal_party to crm_app;
grant update (visibility) on deal.deal_party to crm_app;
grant select, insert, delete on deal.subject_link to crm_app;

-- M1-15: List filters and saved views (PADR-036:52, 004:164, 053:296-297). A saved view stores only a name and
-- a filter spec (entity type + one field + operator); it is never materialized. Running it means calling the
-- normal list route with those filters, so every viewer's own permissions and field visibility apply every
-- time it runs, never a cached or creator-scoped result. Guarded so it can run again (db:watch, then db:commit).
do $saved_view$
begin
  if to_regclass('platform.saved_view') is not null then
    return;
  end if;

  create table platform.saved_view (
    tenant_id        uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id               uuid default uuidv7(),
    entity_type      text not null
                     check (entity_type in ('contact', 'company', 'inquiry', 'task', 'deal', 'conversation')),
    owner_member_id  uuid not null,
    name             text not null check (char_length(name) between 1 and 200),
    -- the filter spec only (field id + operator + value); never rows, never a cached result
    filters          jsonb not null default '{}'::jsonb
                     check (jsonb_typeof(filters) = 'object' and octet_length(filters::text) <= 4000),
    shared           boolean not null default false,
    version          integer not null default 1 check (version >= 1),
    created_at       timestamptz not null,
    updated_at       timestamptz not null,
    primary key (tenant_id, id),
    constraint saved_view_uq unique (tenant_id, owner_member_id, entity_type, name),
    foreign key (tenant_id, owner_member_id) references iam.membership (tenant_id, id)
  );
  call platform.protect_tenant_table('platform.saved_view');
  -- saved_view_uq already covers (tenant_id, owner_member_id, entity_type, ...) lookups and the owner FK
  create index saved_view_shared_idx on platform.saved_view (tenant_id, entity_type) where shared;
end
$saved_view$;

revoke all on platform.saved_view from crm_app;
grant select, insert, delete on platform.saved_view to crm_app;
grant update (name, filters, shared, version, updated_at) on platform.saved_view to crm_app;

create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 27';

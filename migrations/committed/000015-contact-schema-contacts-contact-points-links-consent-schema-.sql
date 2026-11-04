--! Previous: sha1:7b9706d6215d234bc612177995d574c4468425ff
--! Hash: sha1:b1e42c103dcfc0d1765d3779675cfaba7faea817
--! Message: contact schema: contacts, contact points, links, consent, schema version 15

-- Write the migration here. Expand/contract only (PADR-025).

-- M1-04: Contact, contact points, shared contact points, consent (PADR-014, 028, 035). New schema "contact" and four
-- new tenant tables; no change to existing ones.
--  * contact.contact: the person (one per person per tenant). Custom values are JSONB keyed by field definition id.
--  * contact.contact_point: a normalized phone (E.164) or e-mail. One row per value per tenant. "Shared" is
--    derived (more than one Contact linked), never stored.
--  * contact.contact_point_link: which Contact uses which contact point (many to many).
--  * contact.consent: opt-in and opt-out records per contact point, channel and purpose. APPEND-ONLY for crm_app
--    (no UPDATE, no DELETE; 05f 7.1 #18): a new consent is a new record, never an undone opt-out.
-- Guarded so it can run again on a database that already has it (db:watch, then db:commit).
set local lock_timeout = '5s';

do $migration$
begin
  if to_regclass('contact.contact') is not null then
    return;
  end if;

  create schema if not exists contact;

  create table contact.contact (
    tenant_id           uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id                  uuid default uuidv7(),
    name                text not null check (char_length(name) between 1 and 200),
    date_of_birth       date,
    preferred_language  text check (preferred_language ~ '^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$'),
    location_id         uuid,
    custom_values       jsonb not null default '{}'::jsonb check (jsonb_typeof(custom_values) = 'object'),
    status              text not null default 'active' check (status in ('active', 'merged', 'erased')),
    merged_into         uuid,
    version             integer not null default 1 check (version >= 1),
    created_at          timestamptz not null,
    updated_at          timestamptz not null,
    primary key (tenant_id, id),
    check ((status = 'merged') = (merged_into is not null)),
    check (merged_into is null or merged_into <> id),
    -- composite keys: a foreign key check ignores RLS, so a plain id could point into another tenant
    foreign key (tenant_id, location_id) references platform.location (tenant_id, id),
    foreign key (tenant_id, merged_into) references contact.contact (tenant_id, id)
  );
  call platform.protect_tenant_table('contact.contact');
  create index contact_location_idx on contact.contact (tenant_id, location_id) where location_id is not null;

  create table contact.contact_point (
    tenant_id   uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id          uuid default uuidv7(),
    kind        text not null check (kind in ('phone', 'email')),
    value       text not null check (char_length(value) between 3 and 320),
    created_at  timestamptz not null,
    primary key (tenant_id, id),
    unique (tenant_id, kind, value),
    check (kind <> 'phone' or value ~ '^\+[1-9][0-9]{6,14}$'),
    check (kind <> 'email' or (value = lower(value) and value ~ '^[^@\s]+@[^@\s]+$'))
  );
  call platform.protect_tenant_table('contact.contact_point');

  create table contact.contact_point_link (
    tenant_id         uuid not null default platform.current_tenant_id() references platform.tenant (id),
    contact_id        uuid not null,
    contact_point_id  uuid not null,
    is_primary        boolean not null default false,
    created_at        timestamptz not null,
    primary key (tenant_id, contact_id, contact_point_id),
    foreign key (tenant_id, contact_id) references contact.contact (tenant_id, id),
    foreign key (tenant_id, contact_point_id) references contact.contact_point (tenant_id, id)
  );
  call platform.protect_tenant_table('contact.contact_point_link');
  create index contact_point_link_point_idx on contact.contact_point_link (tenant_id, contact_point_id);

  create table contact.consent (
    tenant_id         uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id                uuid default uuidv7(),
    contact_point_id  uuid not null,
    -- the Contact who gave or withdrew it, when known (on a shared point it can be any of its Contacts)
    contact_id        uuid,
    channel           text not null check (channel in ('whatsapp', 'sms', 'email', 'voice')),
    purpose           text not null check (purpose in ('marketing', 'transactional')),
    kind              text not null check (kind in ('opt_in', 'opt_out')),
    -- a short code such as "form", "reply_stop", "staff", "import"; evidence is an id or code, never text
    source            text not null check (source ~ '^[a-z][a-z0-9_.:-]{0,63}$'),
    evidence_ref      text check (evidence_ref ~ '^[A-Za-z0-9_.:-]{1,64}$'),
    recorded_by       uuid,
    recorded_at       timestamptz not null,
    primary key (tenant_id, id),
    foreign key (tenant_id, contact_point_id) references contact.contact_point (tenant_id, id),
    foreign key (tenant_id, contact_id) references contact.contact (tenant_id, id)
  );
  call platform.protect_tenant_table('contact.consent');
  create index consent_point_idx on contact.consent (tenant_id, contact_point_id, channel, purpose, recorded_at desc, id desc);
end
$migration$;

-- Repeatable as written (the schema grant is outside the guard on purpose). Contact: names and the like are updated by commands; id, created_at and tenant never.
-- Contact points are never edited (a new value is a new row); links can be removed; consent is append-only.
grant usage on schema contact to crm_app;
revoke all on contact.contact, contact.contact_point, contact.contact_point_link, contact.consent from crm_app;
grant select, insert on contact.contact to crm_app;
grant update (name, date_of_birth, preferred_language, location_id, custom_values, status, merged_into, version, updated_at)
  on contact.contact to crm_app;
grant select, insert on contact.contact_point to crm_app;
grant select, insert, delete on contact.contact_point_link to crm_app;
grant update (is_primary) on contact.contact_point_link to crm_app;
grant select, insert on contact.consent to crm_app;

create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 15';

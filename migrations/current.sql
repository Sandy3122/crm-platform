-- A10 inbound pipeline: routing, inbox, WhatsApp connections, templates, consent (PADR-045, 048).
-- Expand/contract only. Schema version: 10.

------------------------------------------------------------------------------------------------
-- Inbound schema (PADR-045: routing is a module concern, owns its tables)
------------------------------------------------------------------------------------------------
create schema inbound;
grant usage on schema inbound to crm_app, crm_router;

------------------------------------------------------------------------------------------------
-- Routing table (platform, not tenant — the recorded exception, PADR-003 Stage 07 note).
-- (system, external_account_id) → connection_id, tenant_id, status.
-- Global unique on active entries: a second tenant cannot connect a routed Page.
------------------------------------------------------------------------------------------------
create table inbound.route (
  id             uuid primary key default uuidv7(),
  system         text not null check (system in ('meta_leadgen', 'whatsapp')),
  external_id    text not null check (length(external_id) between 1 and 255),
  tenant_id      uuid not null default platform.current_tenant_id() references platform.tenant (id),
  status         text not null default 'active' check (status in ('active', 'disconnected')),
  connected_at   timestamptz not null default now(),
  disconnected_at timestamptz
);
alter table inbound.route enable row level security;
alter table inbound.route force row level security;

-- Global uniqueness on active entries: only one tenant can own a given external_id
create unique index route_active_unique on inbound.route (system, external_id) where status = 'active';

-- Router reads only the routing table (identifiers only, never tenant data)
create policy router_read on inbound.route for select to crm_router using (true);

-- App can manage routes (connect/disconnect) within its tenant
create policy tenant_isolation on inbound.route using (tenant_id = platform.current_tenant_id());

grant select on inbound.route to crm_router;
grant select, insert, update on inbound.route to crm_app;

------------------------------------------------------------------------------------------------
-- Parked notifications (platform table, not tenant — unknown route, stored with identifiers only)
------------------------------------------------------------------------------------------------
create table inbound.parked_notification (
  id               uuid primary key default uuidv7(),
  system           text not null,
  external_id      text not null,
  vendor_event_id  text not null,
  received_at      timestamptz not null default now(),
  resolved         boolean not null default false,
  resolved_at      timestamptz
);
alter table inbound.parked_notification enable row level security;
alter table inbound.parked_notification force row level security;

create policy router_write on inbound.parked_notification for insert to crm_router with check (true);
create policy router_read on inbound.parked_notification for select to crm_router using (true);
create policy router_update on inbound.parked_notification for update to crm_router using (true);
grant select, insert, update on inbound.parked_notification to crm_router;
grant select, update on inbound.parked_notification to crm_app;

------------------------------------------------------------------------------------------------
-- Inbound inbox (tenant table, with RLS — stores notifications after routing)
------------------------------------------------------------------------------------------------
create table inbound.inbox (
  tenant_id       uuid not null default platform.current_tenant_id() references platform.tenant (id),
  id              uuid primary key default uuidv7(),
  route_id        uuid not null references inbound.route (id),
  system          text not null,
  vendor_event_id text not null,
  event_type      text not null,
  payload         jsonb not null default '{}',
  received_at     timestamptz not null default now(),
  processed       boolean not null default false,
  processed_at    timestamptz,
  source          text not null default 'webhook' check (source in ('webhook', 'sweep', 'hosted_form'))
);
call platform.protect_tenant_table('inbound.inbox');
create unique index inbox_dedup on inbound.inbox (tenant_id, system, vendor_event_id);
grant select, insert, update on inbound.inbox to crm_app;

------------------------------------------------------------------------------------------------
-- WhatsApp connection per route (tenant table)
------------------------------------------------------------------------------------------------
create table inbound.whatsapp_connection (
  tenant_id       uuid not null default platform.current_tenant_id() references platform.tenant (id),
  id              uuid primary key default uuidv7(),
  route_id        uuid not null references inbound.route (id),
  phone_number_id text not null,
  display_phone   text not null,
  waba_id         text not null,
  status          text not null default 'active' check (status in ('active', 'disabled')),
  created_at      timestamptz not null default now()
);
call platform.protect_tenant_table('inbound.whatsapp_connection');
create unique index wa_conn_route on inbound.whatsapp_connection (tenant_id, route_id);
grant select, insert, update on inbound.whatsapp_connection to crm_app;

------------------------------------------------------------------------------------------------
-- WhatsApp template registry per connection (tenant table, PADR-048)
------------------------------------------------------------------------------------------------
create table inbound.whatsapp_template (
  tenant_id         uuid not null default platform.current_tenant_id() references platform.tenant (id),
  id                uuid primary key default uuidv7(),
  connection_id     uuid not null references inbound.whatsapp_connection (id),
  template_name     text not null,
  language          text not null,
  meta_category     text not null check (meta_category in ('UTILITY', 'MARKETING', 'AUTHENTICATION')),
  platform_category text not null check (platform_category in ('transactional', 'marketing')),
  effective_category text not null generated always as (
    case
      when platform_category = 'marketing' then 'marketing'
      when meta_category = 'MARKETING' then 'marketing'
      else 'transactional'
    end
  ) stored,
  meta_status       text not null default 'APPROVED'
    check (meta_status in ('APPROVED', 'PAUSED', 'DISABLED', 'REJECTED', 'PENDING')),
  quality           text not null default 'GREEN' check (quality in ('GREEN', 'YELLOW', 'RED', 'UNKNOWN')),
  params            jsonb not null default '[]',
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);
call platform.protect_tenant_table('inbound.whatsapp_template');
create unique index wa_template_unique on inbound.whatsapp_template (tenant_id, connection_id, template_name, language);
grant select, insert, update on inbound.whatsapp_template to crm_app;

------------------------------------------------------------------------------------------------
-- WhatsApp conversation window (tenant table, PADR-048: 24h free-form window)
------------------------------------------------------------------------------------------------
create table inbound.whatsapp_conversation (
  tenant_id         uuid not null default platform.current_tenant_id() references platform.tenant (id),
  id                uuid primary key default uuidv7(),
  connection_id     uuid not null references inbound.whatsapp_connection (id),
  contact_wa_id     text not null,
  last_inbound_at   timestamptz not null,
  window_expires_at timestamptz not null,
  opted_out         boolean not null default false,
  opted_out_at      timestamptz,
  first_touch_referral jsonb,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);
call platform.protect_tenant_table('inbound.whatsapp_conversation');
create unique index wa_conversation_unique on inbound.whatsapp_conversation (tenant_id, connection_id, contact_wa_id);
grant select, insert, update on inbound.whatsapp_conversation to crm_app;

------------------------------------------------------------------------------------------------
-- WhatsApp consent (tenant table, PADR-048: marketing needs recorded opt-in R-012)
------------------------------------------------------------------------------------------------
create table inbound.whatsapp_consent (
  tenant_id         uuid not null default platform.current_tenant_id() references platform.tenant (id),
  id                uuid primary key default uuidv7(),
  connection_id     uuid not null references inbound.whatsapp_connection (id),
  contact_wa_id     text not null,
  category          text not null check (category in ('transactional', 'marketing')),
  granted           boolean not null,
  evidence          text not null,
  recorded_at       timestamptz not null default now()
);
call platform.protect_tenant_table('inbound.whatsapp_consent');
create index wa_consent_lookup on inbound.whatsapp_consent (tenant_id, connection_id, contact_wa_id, category);
grant select, insert on inbound.whatsapp_consent to crm_app;

------------------------------------------------------------------------------------------------
-- Hosted form registry (tenant table, PADR-045)
------------------------------------------------------------------------------------------------
create table inbound.hosted_form (
  tenant_id       uuid not null default platform.current_tenant_id() references platform.tenant (id),
  id              uuid primary key default uuidv7(),
  form_key        text not null,
  allowed_origins text[] not null default '{}',
  rate_limit_per_minute int not null default 60,
  rate_limit_per_source_per_minute int not null default 10,
  status          text not null default 'active' check (status in ('active', 'disabled')),
  created_at      timestamptz not null default now()
);
call platform.protect_tenant_table('inbound.hosted_form');
create unique index hosted_form_key on inbound.hosted_form (tenant_id, form_key);
grant select, insert, update on inbound.hosted_form to crm_app;

------------------------------------------------------------------------------------------------
-- Schema version bump
------------------------------------------------------------------------------------------------
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 10';


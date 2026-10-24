--! Previous: sha1:1778658b15639b7bd1d86639c9412e5e50142fbc
--! Hash: sha1:73afc71b98381a298e4409ed1f75160ef941ebfc
--! Message: inbound pipeline: routing, inbox, WhatsApp, hosted forms, schema version 10

-- A10 inbound pipeline: routing, inbox, WhatsApp connections, templates, consent (PADR-045, 048).
-- Expand/contract only. Schema version: 10.
-- Reviewed 2026-10-24 (migration-reviewer, isolation-auditor): tenant tables use (tenant_id, id) keys and two-column
-- links so a row can never point at another tenant's row; the app role cannot change what a route points at; hosted-form
-- entries can be stored in the inbox; templates start as PENDING; a form needs at least one allowed origin.
-- The block makes the file safe to run again.
do $migration$
begin
  if to_regnamespace('inbound') is not null then
    return;
  end if;

  set local lock_timeout = '5s';

  create schema inbound;
  grant usage on schema inbound to crm_app, crm_router;

  ----------------------------------------------------------------------------------------------
  -- Routing table (platform, not tenant — the recorded exception, PADR-003 Stage 07 note).
  -- (system, external_id) → tenant_id, status. Global unique on active entries: a second tenant
  -- cannot connect a routed Page. What a route points at never changes after it is written:
  -- crm_app may only change status and disconnected_at.
  ----------------------------------------------------------------------------------------------
  create table inbound.route (
    id              uuid primary key default uuidv7(),
    system          text not null check (system in ('meta_leadgen', 'whatsapp')),
    external_id     text not null check (length(external_id) between 1 and 255),
    tenant_id       uuid not null default platform.current_tenant_id() references platform.tenant (id),
    status          text not null default 'active' check (status in ('active', 'disconnected')),
    connected_at    timestamptz not null default now(),
    disconnected_at timestamptz,
    unique (tenant_id, id),
    unique (tenant_id, id, system),
    check ((status = 'active') = (disconnected_at is null))
  );
  -- A disconnected route stays disconnected: reconnecting inserts a new route, which only the vendor sign-in
  -- callback may do. Otherwise a tenant could take back a Page or number without proof.
  create function inbound.route_keep_disconnected() returns trigger
    language plpgsql as $$
  begin
    if old.status = 'disconnected' then
      raise exception 'a disconnected route cannot be changed' using errcode = '23514';
    end if;
    return new;
  end
  $$;
  create trigger route_keep_disconnected before update on inbound.route
    for each row execute function inbound.route_keep_disconnected();
  alter table inbound.route enable row level security;
  alter table inbound.route force row level security;

  create unique index route_active_unique on inbound.route (system, external_id) where status = 'active';

  -- Router reads identifiers only, never tenant data
  create policy router_read on inbound.route for select to crm_router using (true);
  create policy tenant_isolation on inbound.route using (tenant_id = platform.current_tenant_id());

  grant select (id, tenant_id, system, external_id, status) on inbound.route to crm_router;
  grant select, insert on inbound.route to crm_app;
  grant update (status, disconnected_at) on inbound.route to crm_app;

  ----------------------------------------------------------------------------------------------
  -- Parked notifications (platform table: unknown route, identifiers only). Only crm_router uses it.
  ----------------------------------------------------------------------------------------------
  create table inbound.parked_notification (
    id               uuid primary key default uuidv7(),
    system           text not null check (system in ('meta_leadgen', 'whatsapp')),
    external_id      text not null check (length(external_id) between 1 and 255),
    vendor_event_id  text not null check (length(vendor_event_id) between 1 and 255),
    received_at      timestamptz not null default now(),
    resolved         boolean not null default false,
    resolved_at      timestamptz,
    unique (system, vendor_event_id),
    check (resolved = (resolved_at is not null))
  );
  create index parked_notification_open on inbound.parked_notification (received_at) where not resolved;
  alter table inbound.parked_notification enable row level security;
  alter table inbound.parked_notification force row level security;

  create policy router_write on inbound.parked_notification for insert to crm_router with check (true);
  create policy router_read on inbound.parked_notification for select to crm_router using (true);
  create policy router_update on inbound.parked_notification for update to crm_router using (true);
  grant select, insert on inbound.parked_notification to crm_router;
  grant update (resolved, resolved_at) on inbound.parked_notification to crm_router;

  ----------------------------------------------------------------------------------------------
  -- Hosted form registry (tenant table, PADR-045). At least one allowed origin: an empty list
  -- would accept every website.
  ----------------------------------------------------------------------------------------------
  create table inbound.hosted_form (
    tenant_id       uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id              uuid not null default uuidv7(),
    form_key        text not null check (length(form_key) between 1 and 100),
    allowed_origins text[] not null check (
      cardinality(allowed_origins) >= 1
      and array_position(allowed_origins, null) is null
      and not allowed_origins && array['', '*', 'null']
    ),
    rate_limit_per_minute int not null default 60 check (rate_limit_per_minute > 0),
    rate_limit_per_source_per_minute int not null default 10 check (rate_limit_per_source_per_minute > 0),
    status          text not null default 'active' check (status in ('active', 'disabled')),
    created_at      timestamptz not null default now(),
    primary key (tenant_id, id),
    unique (tenant_id, form_key)
  );
  call platform.protect_tenant_table('inbound.hosted_form');
  grant select, insert, update on inbound.hosted_form to crm_app;

  ----------------------------------------------------------------------------------------------
  -- Inbound inbox (tenant table). An entry comes from a routed webhook/sweep (route_id) or from a
  -- hosted form (hosted_form_id): exactly one of the two.
  ----------------------------------------------------------------------------------------------
  create table inbound.inbox (
    tenant_id       uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id              uuid not null default uuidv7(),
    route_id        uuid,
    hosted_form_id  uuid,
    system          text not null check (system in ('meta_leadgen', 'whatsapp', 'hosted_form')),
    vendor_event_id text not null check (length(vendor_event_id) between 1 and 255),
    event_type      text not null check (length(event_type) between 1 and 100),
    payload         jsonb not null default '{}' check (pg_column_size(payload) <= 65536),
    received_at     timestamptz not null default now(),
    processed       boolean not null default false,
    processed_at    timestamptz,
    source          text not null default 'webhook' check (source in ('webhook', 'sweep', 'hosted_form')),
    primary key (tenant_id, id),
    foreign key (tenant_id, route_id, system) references inbound.route (tenant_id, id, system),
    foreign key (tenant_id, hosted_form_id) references inbound.hosted_form (tenant_id, id),
    check (num_nonnulls(route_id, hosted_form_id) = 1),
    check ((system = 'hosted_form') = (hosted_form_id is not null)),
    check ((source = 'hosted_form') = (hosted_form_id is not null)),
    check (processed = (processed_at is not null))
  );
  call platform.protect_tenant_table('inbound.inbox');
  create unique index inbox_dedup on inbound.inbox (tenant_id, system, vendor_event_id);
  create index inbox_route on inbound.inbox (tenant_id, route_id);
  create index inbox_unprocessed on inbound.inbox (tenant_id, received_at) where not processed;
  grant select, insert on inbound.inbox to crm_app;
  grant update (processed, processed_at) on inbound.inbox to crm_app;

  ----------------------------------------------------------------------------------------------
  -- WhatsApp connection per route (tenant table)
  ----------------------------------------------------------------------------------------------
  create table inbound.whatsapp_connection (
    tenant_id       uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id              uuid not null default uuidv7(),
    route_id        uuid not null,
    phone_number_id text not null check (length(phone_number_id) between 1 and 100),
    display_phone   text not null check (length(display_phone) between 1 and 50),
    waba_id         text not null check (length(waba_id) between 1 and 100),
    status          text not null default 'active' check (status in ('active', 'disabled')),
    created_at      timestamptz not null default now(),
    primary key (tenant_id, id),
    foreign key (tenant_id, route_id) references inbound.route (tenant_id, id),
    unique (tenant_id, route_id)
  );
  call platform.protect_tenant_table('inbound.whatsapp_connection');
  grant select, insert on inbound.whatsapp_connection to crm_app;
  grant update (status) on inbound.whatsapp_connection to crm_app;

  ----------------------------------------------------------------------------------------------
  -- WhatsApp template registry per connection (tenant table, PADR-048). New templates are not
  -- sendable until Meta approves them.
  ----------------------------------------------------------------------------------------------
  create table inbound.whatsapp_template (
    tenant_id         uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id                uuid not null default uuidv7(),
    connection_id     uuid not null,
    template_name     text not null check (length(template_name) between 1 and 512),
    language          text not null check (length(language) between 1 and 20),
    meta_category     text not null check (meta_category in ('UTILITY', 'MARKETING', 'AUTHENTICATION')),
    platform_category text not null check (platform_category in ('transactional', 'marketing')),
    effective_category text not null generated always as (
      case
        when platform_category = 'marketing' then 'marketing'
        when meta_category = 'MARKETING' then 'marketing'
        else 'transactional'
      end
    ) stored,
    meta_status       text not null default 'PENDING'
      check (meta_status in ('APPROVED', 'PAUSED', 'DISABLED', 'REJECTED', 'PENDING')),
    quality           text not null default 'UNKNOWN' check (quality in ('GREEN', 'YELLOW', 'RED', 'UNKNOWN')),
    params            jsonb not null default '[]',
    created_at        timestamptz not null default now(),
    updated_at        timestamptz not null default now(),
    primary key (tenant_id, id),
    foreign key (tenant_id, connection_id) references inbound.whatsapp_connection (tenant_id, id),
    unique (tenant_id, connection_id, template_name, language)
  );
  call platform.protect_tenant_table('inbound.whatsapp_template');
  grant select, insert on inbound.whatsapp_template to crm_app;
  grant update (meta_status, quality, params, updated_at) on inbound.whatsapp_template to crm_app;

  ----------------------------------------------------------------------------------------------
  -- WhatsApp conversation window (tenant table, PADR-048: 24h free-form window)
  ----------------------------------------------------------------------------------------------
  create table inbound.whatsapp_conversation (
    tenant_id         uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id                uuid not null default uuidv7(),
    connection_id     uuid not null,
    contact_wa_id     text not null check (length(contact_wa_id) between 1 and 50),
    last_inbound_at   timestamptz not null,
    window_expires_at timestamptz not null,
    opted_out         boolean not null default false,
    opted_out_at      timestamptz,
    check (opted_out = (opted_out_at is not null)),
    first_touch_referral jsonb,
    created_at        timestamptz not null default now(),
    updated_at        timestamptz not null default now(),
    primary key (tenant_id, id),
    foreign key (tenant_id, connection_id) references inbound.whatsapp_connection (tenant_id, id),
    unique (tenant_id, connection_id, contact_wa_id)
  );
  call platform.protect_tenant_table('inbound.whatsapp_conversation');
  grant select, insert on inbound.whatsapp_conversation to crm_app;
  grant update (last_inbound_at, window_expires_at, updated_at, opted_out, opted_out_at)
    on inbound.whatsapp_conversation to crm_app;

  ----------------------------------------------------------------------------------------------
  -- WhatsApp consent (tenant table, append-only, PADR-048: marketing needs recorded opt-in R-012)
  ----------------------------------------------------------------------------------------------
  create table inbound.whatsapp_consent (
    tenant_id         uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id                uuid not null default uuidv7(),
    connection_id     uuid not null,
    contact_wa_id     text not null check (length(contact_wa_id) between 1 and 50),
    category          text not null check (category in ('transactional', 'marketing')),
    granted           boolean not null,
    evidence          text not null check (length(evidence) <= 500),
    recorded_at       timestamptz not null default now(),
    primary key (tenant_id, id),
    foreign key (tenant_id, connection_id) references inbound.whatsapp_connection (tenant_id, id)
  );
  call platform.protect_tenant_table('inbound.whatsapp_consent');
  create index wa_consent_lookup on inbound.whatsapp_consent
    (tenant_id, connection_id, contact_wa_id, category, recorded_at desc, id desc);
  grant select, insert on inbound.whatsapp_consent to crm_app;

  ----------------------------------------------------------------------------------------------
  -- Schema version bump
  ----------------------------------------------------------------------------------------------
  create or replace function platform.schema_version() returns integer
    language sql stable parallel safe as 'select 10';
end
$migration$;

--! Previous: sha1:33dde19ac16644f9df1b4a9273ad226a16dc4c4c
--! Hash: sha1:635df144839a62f83cae4fa9201d361a8f83d160

-- M5-04 (PADR-045 `05c` 294, `05f` §7.1 item 15): a tenant's connected Facebook Page (block 1), and M5-07 (`05f` §7.1
-- item 17): the router's read of a hosted form by its key (block 2). Expand only (PADR-025). Written to be safe to
-- run twice (graphile-migrate re-runs current.sql while it is being developed).

set local lock_timeout = '5s';

----------------------------------------------------------------------------------------------
-- 1. M5-04: a tenant's connected Facebook Page. Written by crm_connector only (with the route, in one transaction);
--    crm_app reads it and keeps two bookkeeping columns (the admin's default Location for leads, and when the Page was
--    last read successfully). The Page token is in the secret store; only its reference is here. One connection per
--    route (the route never changes, M5-05 review M1). `health` is a provider-neutral label ('ok', 'token_rejected',
--    'no_lead_access', 'unsubscribe_unconfirmed'): codes only, no names or text from Meta beyond the Page name.
----------------------------------------------------------------------------------------------
do $meta_page_connection$
begin
  if to_regclass('inbound.meta_page_connection') is not null then
    return;
  end if;
  create table inbound.meta_page_connection (
    tenant_id           uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id                  uuid not null default uuidv7(),
    route_id            uuid not null,
    page_id             text not null check (page_id ~ '^[0-9]{1,64}$'),
    page_name           text not null check (length(page_name) between 1 and 200),
    secret_ref          text not null check (length(secret_ref) between 1 and 200),
    default_location_id uuid,
    status              text not null default 'active'
                          check (status in ('active', 'paused', 'removed', 'unsubscribe_unconfirmed')),
    health              text not null default 'ok'
                          check (health in ('ok', 'token_rejected', 'no_lead_access')),
    last_success_at     timestamptz,
    connected_at        timestamptz not null default now(),
    removed_at          timestamptz,
    created_at          timestamptz not null default now(),
    -- the end states (removed, or removed with Meta's unsubscribe not confirmed) and removed_at say the same thing
    check ((status in ('removed', 'unsubscribe_unconfirmed')) = (removed_at is not null)),
    primary key (tenant_id, id),
    unique (tenant_id, route_id),
    foreign key (tenant_id, route_id) references inbound.route (tenant_id, id),
    foreign key (tenant_id, default_location_id) references platform.location (tenant_id, id)
  );
  call platform.protect_tenant_table('inbound.meta_page_connection');
end
$meta_page_connection$;
grant select on inbound.meta_page_connection to crm_app;
grant update (default_location_id, last_success_at, health) on inbound.meta_page_connection to crm_app;
grant select, insert on inbound.meta_page_connection to crm_connector;
grant update (page_name, status, secret_ref, health, removed_at) on inbound.meta_page_connection to crm_connector;

-- A removed connection stays removed (as a disconnected route does, and as inbound.whatsapp_connection does): it cannot
-- be switched back on, so the sweep's resolver can trust an `active` row. `unsubscribe_unconfirmed` (Meta may still
-- deliver) may later move on to `removed` once the unsubscribe is confirmed, and nowhere else. Connecting the same
-- Page again makes a new route and a new connection.
create or replace function inbound.meta_page_connection_keep_removed() returns trigger
  language plpgsql as $$
begin
  if old.status in ('removed', 'unsubscribe_unconfirmed') and new.status not in ('removed', 'unsubscribe_unconfirmed') then
    raise exception 'a removed Page connection cannot be changed back' using errcode = '23514';
  end if;
  if old.status = 'removed' and new.status <> 'removed' then
    raise exception 'a removed Page connection cannot be changed back' using errcode = '23514';
  end if;
  return new;
end
$$;
drop trigger if exists keep_removed on inbound.meta_page_connection;
create trigger keep_removed before update on inbound.meta_page_connection
  for each row execute function inbound.meta_page_connection_keep_removed();

----------------------------------------------------------------------------------------------
-- 2. M5-07 (`05f` §7.1 item 17, owner-approved 2026-11-23): the public hosted-form key lookup has no tenant in the
--    request, so the router role reads a form by its key: identifiers, origins and limits only (no answers).
----------------------------------------------------------------------------------------------
do $hosted_form_router$
begin
  if not exists (select 1 from pg_policies where schemaname = 'inbound' and tablename = 'hosted_form'
                 and policyname = 'router_read') then
    create policy router_read on inbound.hosted_form for select to crm_router using (true);
  end if;
end
$hosted_form_router$;
grant select (id, tenant_id, form_key, status, allowed_origins, rate_limit_per_minute, rate_limit_per_source_per_minute)
  on inbound.hosted_form to crm_router;

----------------------------------------------------------------------------------------------
-- 3. M5-04: the admin's requests to connect, reconnect, pause, resume, change or remove a Page, as asynchronous work
--    (a request's own transaction cannot open the crm_connector transaction). One row per request: the route
--    handler stores the Page token in the secret store, writes this row (`pending`) and queues one work item; the
--    work kind runs the command and ends the row `done` or `failed` with one fixed code. The row holds the token's
--    secret reference only until it ends (then null); it never holds the token or any text from Meta.
----------------------------------------------------------------------------------------------
do $meta_page_request$
begin
  if to_regclass('inbound.meta_page_request') is not null then
    return;
  end if;
  create table inbound.meta_page_request (
    tenant_id               uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id                      uuid not null default uuidv7(),
    kind                    text not null check (kind in ('connect', 'reconnect', 'pause', 'resume', 'remove')),
    connection_id           uuid,
    status                  text not null default 'pending' check (status in ('pending', 'done', 'failed')),
    error_code              text check (error_code in
                              ('invalid_input', 'token_refused', 'no_lead_access', 'page_unavailable',
                               'provider_failed', 'not_found')),
    idempotency_key         text not null check (length(idempotency_key) between 1 and 255),
    secret_ref              text check (secret_ref is null or length(secret_ref) between 1 and 200),
    page_id                 text check (page_id is null or page_id ~ '^[0-9]{1,64}$'),
    page_name               text check (page_name is null or length(page_name) between 1 and 200),
    default_location_id     uuid,
    requested_by_membership uuid,
    work_item_id            uuid,
    created_at              timestamptz not null,
    updated_at              timestamptz not null,
    completed_at            timestamptz,
    primary key (tenant_id, id),
    unique (tenant_id, idempotency_key),
    foreign key (tenant_id, connection_id) references inbound.meta_page_connection (tenant_id, id),
    foreign key (tenant_id, default_location_id) references platform.location (tenant_id, id),
    foreign key (tenant_id, requested_by_membership) references iam.membership (tenant_id, id),
    -- a connect names its Page; every other kind names its connection
    check (kind = 'connect' or connection_id is not null),
    check (kind <> 'connect' or (page_id is not null and page_name is not null)),
    check ((status = 'failed') = (error_code is not null)),
    check (status = 'pending' or (completed_at is not null and secret_ref is null)),
    -- a pending connect or reconnect holds the Page token's reference until it ends
    check (status <> 'pending' or kind not in ('connect', 'reconnect') or secret_ref is not null)
  );
  call platform.protect_tenant_table('inbound.meta_page_request');
  create index meta_page_request_connection_idx on inbound.meta_page_request (tenant_id, connection_id, created_at);
  -- a request sweep reads the requests that stayed pending, across tenants, by age
  create index meta_page_request_pending_idx on inbound.meta_page_request (created_at) where status = 'pending';
end
$meta_page_request$;
grant select, insert on inbound.meta_page_request to crm_app;
grant update (status, error_code, connection_id, secret_ref, work_item_id, updated_at, completed_at)
  on inbound.meta_page_request to crm_app;

-- A request's end is final and its bookkeeping columns move once (as inbound.connection_request does, 000039): an ended
-- request cannot be reopened, the token reference can only be cleared (never pointed at another secret), the
-- connection and the work item are set once. (Migration review of block 3, 2026-11-26.)
create or replace function inbound.meta_page_request_guard() returns trigger
  language plpgsql as $$
begin
  if old.status <> 'pending' then
    raise exception 'an ended request cannot be changed' using errcode = '23514';
  end if;
  if new.secret_ref is distinct from old.secret_ref and new.secret_ref is not null then
    raise exception 'a request''s secret reference can only be cleared' using errcode = '23514';
  end if;
  if new.connection_id is distinct from old.connection_id and old.connection_id is not null then
    raise exception 'a request''s connection cannot be changed' using errcode = '23514';
  end if;
  if new.work_item_id is distinct from old.work_item_id and old.work_item_id is not null then
    raise exception 'a request''s work item cannot be changed' using errcode = '23514';
  end if;
  return new;
end
$$;
drop trigger if exists meta_page_request_guard on inbound.meta_page_request;
create trigger meta_page_request_guard before update on inbound.meta_page_request
  for each row execute function inbound.meta_page_request_guard();


create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 40';

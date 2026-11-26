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

create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 40';

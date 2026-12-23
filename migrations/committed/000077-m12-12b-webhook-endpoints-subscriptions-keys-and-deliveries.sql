--! Previous: sha1:6b1c6e4d870eabaf1f0f97eb3c225d256fd2b235
--! Hash: sha1:5b585c9ac1f3c1ec7955839e436f4191dd2d7b78
--! Message: m12-12b webhook endpoints subscriptions keys and deliveries

-- Write the migration here. Expand/contract only (PADR-025).

-- M12-12b (PADR-043, 050, 099): webhook endpoints of a tenant, what they subscribe to, their keys and their deliveries.
--  * webhook_key is the only place that names a webhook secret. A row is committed BEFORE its secret is stored and goes only
--    AFTER its secret is removed. `retire_at` says when that is due: a reservation gets one hour, a replaced key 24 hours,
--    a deleted endpoint's key at once; null is the current key. One sweep removes whatever is due.
--  * webhook_delivery is written by M12-13. It names the change entry; it holds no record id, address, body or answer text.
--    No foreign key to change_entry: the feed purge must not depend on it.
--  * Record types, change types and error codes are closed lists in the code; the CHECKs hold their shape only.
--  * Expand only: new tables that an older release neither reads nor writes. The foreign keys lock iam.service_client and
--    platform.tenant until the commit: give up loudly rather than queue.
set local lock_timeout = '5s';

do $m12_12b$
begin
  if to_regclass('platform.webhook_endpoint') is not null then
    return;
  end if;

  create table platform.webhook_endpoint (
    tenant_id             uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id                    uuid not null,
    service_client_id     uuid not null,
    name                  text not null check (length(name) between 1 and 100),
    url                   text check (length(url) between 1 and 2048),
    host                  text check (length(host) between 1 and 253),  -- of `url`; all that an export or audit may show
    signature_scheme      text not null check (signature_scheme in ('v2a', 'v1')),
    -- health (M12-13, M12-14)
    state                 text not null default 'healthy' check (state in ('healthy', 'failing', 'paused', 'disabled')),
    state_changed_at      timestamptz not null,
    consecutive_failures  integer not null default 0 check (consecutive_failures >= 0),
    failing_since         timestamptz,
    last_success_at       timestamptz,
    slow_until            timestamptz,  -- Retry-After of a 429 or 503
    next_send_at          timestamptz,  -- the endpoint's rate limit: no send before this
    row_version           integer not null default 1,  -- changes by a person or client only: the ETag
    created_at            timestamptz not null,
    updated_at            timestamptz not null,
    deleted_at            timestamptz,
    primary key (tenant_id, id),
    foreign key (tenant_id, service_client_id) references iam.service_client (tenant_id, id),
    check ((url is null) = (deleted_at is not null)),
    check ((url is null) = (host is null))
  );
  call platform.protect_tenant_table('platform.webhook_endpoint');
  create index webhook_endpoint_client on platform.webhook_endpoint (tenant_id, service_client_id);
  grant select, insert, delete on platform.webhook_endpoint to crm_app;
  -- never the tenant, the client, the scheme or the creation time
  grant update (name, url, host, state, state_changed_at, consecutive_failures, failing_since, last_success_at, slow_until,
                next_send_at, row_version, updated_at, deleted_at) on platform.webhook_endpoint to crm_app;

  create table platform.webhook_subscription (
    tenant_id      uuid not null default platform.current_tenant_id() references platform.tenant (id),
    endpoint_id    uuid not null,
    resource_type  text not null check (resource_type ~ '^[a-z][a-z_]{1,62}$'),
    change_type    text not null check (change_type ~ '^[a-z][a-z_]{1,62}$'),
    primary key (tenant_id, endpoint_id, resource_type, change_type),
    foreign key (tenant_id, endpoint_id) references platform.webhook_endpoint (tenant_id, id) on delete cascade
  );
  call platform.protect_tenant_table('platform.webhook_subscription');
  -- the fan-out asks who wants this change
  create index webhook_subscription_change on platform.webhook_subscription (tenant_id, resource_type, change_type);
  grant select, insert, delete on platform.webhook_subscription to crm_app;

  create table platform.webhook_key (
    tenant_id         uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id                uuid not null,
    endpoint_id       uuid,  -- null: reserved, its endpoint is not saved yet
    signature_scheme  text not null check (signature_scheme in ('v2a', 'v1')),
    secret_ref        text not null check (secret_ref ~ '^sec_webhook_key_[0-9a-f]{32}$'),
    public_key        text check (public_key ~ '^whpk_[A-Za-z0-9+/]{43}=$'),
    created_at        timestamptz not null,
    retire_at         timestamptz,
    primary key (tenant_id, id),
    unique (tenant_id, secret_ref),
    foreign key (tenant_id, endpoint_id) references platform.webhook_endpoint (tenant_id, id),
    check (endpoint_id is not null or retire_at is not null),
    check ((signature_scheme = 'v2a') = (public_key is not null))
  );
  call platform.protect_tenant_table('platform.webhook_key');
  create unique index webhook_key_current on platform.webhook_key (tenant_id, endpoint_id) where retire_at is null;
  create index webhook_key_endpoint on platform.webhook_key (tenant_id, endpoint_id);
  create index webhook_key_due on platform.webhook_key (tenant_id, retire_at) where retire_at is not null;
  grant select, insert, delete on platform.webhook_key to crm_app;
  grant update (endpoint_id, retire_at) on platform.webhook_key to crm_app;

  create table platform.webhook_delivery (
    tenant_id         uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id                uuid not null default uuidv7(),  -- the webhook-id is made from it, so it is the same on every attempt
    endpoint_id       uuid not null,
    kind              text not null check (kind in ('change', 'ping')),
    change_entry_id   uuid,
    state             text not null default 'waiting'
      check (state in ('waiting', 'sending', 'delivered', 'dead', 'dropped')),
    attempts          integer not null default 0 check (attempts >= 0),
    next_attempt_at   timestamptz not null,
    lease_until       timestamptz,
    last_attempt_at   timestamptz,
    last_status       smallint check (last_status between 100 and 999),
    last_error        text check (last_error ~ '^[a-z][a-z0-9_]{1,62}$'),
    last_duration_ms  integer check (last_duration_ms >= 0),
    replays           integer not null default 0 check (replays >= 0),
    created_at        timestamptz not null,
    finished_at       timestamptz,
    primary key (tenant_id, id),
    unique (tenant_id, endpoint_id, change_entry_id),  -- a fan-out that runs twice makes one delivery
    foreign key (tenant_id, endpoint_id) references platform.webhook_endpoint (tenant_id, id),
    check ((kind = 'change') = (change_entry_id is not null)),
    check ((state = 'sending') = (lease_until is not null)),
    check ((state in ('delivered', 'dead', 'dropped')) = (finished_at is not null))
  );
  call platform.protect_tenant_table('platform.webhook_delivery');
  create index webhook_delivery_due on platform.webhook_delivery (tenant_id, endpoint_id, next_attempt_at)
    where state = 'waiting';
  create index webhook_delivery_sending on platform.webhook_delivery (tenant_id, endpoint_id, lease_until)
    where state = 'sending';
  create index webhook_delivery_recent on platform.webhook_delivery (tenant_id, endpoint_id, id desc);
  create index webhook_delivery_age on platform.webhook_delivery (tenant_id, created_at);
  grant select, insert, delete on platform.webhook_delivery to crm_app;
  -- never what is delivered and to whom
  grant update (state, attempts, next_attempt_at, lease_until, last_attempt_at, last_status, last_error, last_duration_ms,
                replays, finished_at) on platform.webhook_delivery to crm_app;
end
$m12_12b$ language plpgsql;

create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 77';

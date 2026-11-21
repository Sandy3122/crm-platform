--! Previous: sha1:072db64ecc5c61eb1511f169f0e421744a420fdc
--! Hash: sha1:bb321967d3812566f0a8f50bf4e471999fe7ad76
--! Message: M4-03: Gallabox connection and the setup role

-- M4-03 (PADR-081, 05f 514): the Gallabox connection, and route writes move from crm_app to crm_connector.
-- Expand only (PADR-025), except the one grant change the owner approved on 2026-11-21: crm_app can no longer
-- write the routing table. Nothing in the running product writes a route through crm_app (the connect command is new).
-- Written to be safe to run twice (graphile-migrate re-runs current.sql while it is being developed).

set local lock_timeout = '5s';

----------------------------------------------------------------------------------------------
-- 1. New routed systems. `gallabox`: the route's external_id is the SHA-256 digest of the connection's webhook path
--    token (a token is never stored; PADR-081 item 5). `gallabox_channel`: the external_id is the provider's channel
--    id, so one channel can belong to only one tenant at a time (the existing unique index on active routes); it is
--    never used to receive events.
----------------------------------------------------------------------------------------------
alter table inbound.route drop constraint if exists route_system_check;
alter table inbound.route add constraint route_system_check
  check (system in ('meta_leadgen', 'whatsapp', 'gallabox', 'gallabox_channel'));
alter table inbound.parked_notification drop constraint if exists parked_notification_system_check;
alter table inbound.parked_notification add constraint parked_notification_system_check
  check (system in ('meta_leadgen', 'whatsapp', 'gallabox'));
alter table inbound.inbox drop constraint if exists inbox_system_check;
-- not valid: no scan of the inbox under an exclusive lock; existing rows already satisfy it, and it is validated in
-- the next migration (new rows are checked from now on)
alter table inbound.inbox add constraint inbox_system_check
  check (system in ('meta_leadgen', 'whatsapp', 'gallabox', 'hosted_form')) not valid;

----------------------------------------------------------------------------------------------
-- 2. The messaging connection names its provider and carries the Gallabox facts. The secret itself (the key
--    pair) is in the secret store; only its reference is here. The token is stored as a digest only.
----------------------------------------------------------------------------------------------
alter table inbound.whatsapp_connection
  add column if not exists provider text not null default 'meta_cloud',
  add column if not exists provider_account_id text,
  add column if not exists provider_channel_id text,
  add column if not exists webhook_token_digest text,
  add column if not exists secret_ref text,
  add column if not exists provider_webhook_id text,
  add column if not exists last_event_at timestamptz,
  add column if not exists silence_alert_open boolean not null default false,
  -- during a token rotation the old route still maps to this connection until the provider has moved
  add column if not exists previous_route_id uuid;

alter table inbound.whatsapp_connection drop constraint if exists whatsapp_connection_provider_check;
alter table inbound.whatsapp_connection add constraint whatsapp_connection_provider_check
  check (provider in ('meta_cloud', 'gallabox'));
alter table inbound.whatsapp_connection drop constraint if exists whatsapp_connection_provider_ids_check;
alter table inbound.whatsapp_connection add constraint whatsapp_connection_provider_ids_check
  check (length(provider_account_id) between 1 and 255 and length(provider_channel_id) between 1 and 255
         or provider_account_id is null or provider_channel_id is null);
alter table inbound.whatsapp_connection drop constraint if exists whatsapp_connection_token_check;
alter table inbound.whatsapp_connection add constraint whatsapp_connection_token_check
  check (webhook_token_digest is null or webhook_token_digest ~ '^[0-9a-f]{64}$');
alter table inbound.whatsapp_connection drop constraint if exists whatsapp_connection_refs_check;
alter table inbound.whatsapp_connection add constraint whatsapp_connection_refs_check
  check ((secret_ref is null or length(secret_ref) between 1 and 200)
         and (provider_webhook_id is null or length(provider_webhook_id) between 1 and 255));

-- A Gallabox connection has no Meta phone number id or WABA id.
alter table inbound.whatsapp_connection alter column phone_number_id drop not null;
alter table inbound.whatsapp_connection alter column waba_id drop not null;
alter table inbound.whatsapp_connection drop constraint if exists whatsapp_connection_meta_fields;
alter table inbound.whatsapp_connection add constraint whatsapp_connection_meta_fields
  check (provider <> 'meta_cloud' or (phone_number_id is not null and waba_id is not null));
alter table inbound.whatsapp_connection drop constraint if exists whatsapp_connection_gallabox_fields;
alter table inbound.whatsapp_connection add constraint whatsapp_connection_gallabox_fields
  check (provider <> 'gallabox' or (provider_account_id is not null and provider_channel_id is not null
    and webhook_token_digest is not null and secret_ref is not null));

-- `removed` ends a connection for good (the routes are disconnected, the webhook and the secret are deleted).
alter table inbound.whatsapp_connection drop constraint if exists whatsapp_connection_status_check;
alter table inbound.whatsapp_connection add constraint whatsapp_connection_status_check
  check (status in ('active', 'disabled', 'removed'));

-- (An earlier draft had cross-tenant unique indexes here; the catalog gate requires every unique index to include
-- tenant_id, and cross-tenant uniqueness belongs on the routing table, which is what section 1 does.)
drop index if exists inbound.whatsapp_connection_channel_unique;
drop index if exists inbound.whatsapp_connection_token_unique;

-- A removed connection stays removed (as a disconnected route does): it cannot be switched back on, so it cannot
-- claim its channel again while its routes are disconnected. Connecting again makes a new connection.
create or replace function inbound.whatsapp_connection_keep_removed() returns trigger
  language plpgsql as $$
begin
  if old.status = 'removed' and new.status <> 'removed' then
    raise exception 'a removed connection cannot be changed back' using errcode = '23514';
  end if;
  return new;
end
$$;
drop trigger if exists keep_removed on inbound.whatsapp_connection;
create trigger keep_removed before update on inbound.whatsapp_connection
  for each row execute function inbound.whatsapp_connection_keep_removed();

----------------------------------------------------------------------------------------------
-- 3. crm_connector: the only role that writes the routing table and the connection. It runs inside the tenant's own
--    context (the standard tenant_isolation policy applies to it). crm_app keeps reading and the webhook bookkeeping.
----------------------------------------------------------------------------------------------
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'crm_connector') then
    raise exception 'role crm_connector is missing: run the database bootstrap (npm run setup:dev) first';
  end if;
  execute format('grant connect on database %I to crm_connector', current_database());
end $$;

grant usage on schema platform, inbound to crm_connector;
grant select, insert on inbound.route to crm_connector;
grant update (status, disconnected_at) on inbound.route to crm_connector;
grant select, insert on inbound.whatsapp_connection to crm_connector;
grant update (route_id, previous_route_id, status, webhook_token_digest, secret_ref, provider_webhook_id)
  on inbound.whatsapp_connection to crm_connector;

revoke insert on inbound.route from crm_app;
revoke update (status, disconnected_at) on inbound.route from crm_app;

-- The connection is written by crm_connector only: crm_app keeps its reads and the two bookkeeping columns below.
revoke insert on inbound.whatsapp_connection from crm_app;
revoke update (status) on inbound.whatsapp_connection from crm_app;

-- Webhook bookkeeping stays with crm_app: the time of the last event and the silence alert flag.
grant update (last_event_at, silence_alert_open) on inbound.whatsapp_connection to crm_app;

create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 38';

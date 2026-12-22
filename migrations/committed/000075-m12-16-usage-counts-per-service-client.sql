--! Previous: sha1:c54979e3a5e3a2845501ae78ff8acb883c366686
--! Hash: sha1:5f69a1dc6d36243febf8003dbb4180149515322f
--! Message: M12-16 usage counts per service client

-- Write the migration here. Expand/contract only (PADR-025).

-- M12-16 (PADR-044): usage per service client. One row per client, UTC day and measure: all requests, answers replayed from
-- an Idempotency-Key, calls that used a deprecated part, and one per stable error code. Written in batches by the API
-- (src/platform/http/client-usage-store.ts), kept 90 days. Ids, codes, days and counts only: no path, record id or query.
--  * The CHECK holds the shape of a measure. The closed list of codes is PROBLEMS in the code, so a new code needs no
--    migration; the row count is bounded by clients x 90 days x that list.
--  * Expand only: a new table that an older release neither reads nor writes. The foreign keys lock
--    iam.service_client and platform.tenant until the commit: measured, writes to both wait and reads do not. Give up
--    loudly rather than queue.
set local lock_timeout = '5s';

do $m12_16$
begin
  if to_regclass('platform.service_client_usage') is not null then
    return;
  end if;
  create table platform.service_client_usage (
    tenant_id          uuid not null default platform.current_tenant_id() references platform.tenant (id),
    service_client_id  uuid not null,
    day                date not null,
    measure            text not null
      check (measure ~ '^(requests|idempotency_replays|deprecated_calls|error\.[a-z][a-z_]{1,62})$'),
    n                  bigint not null check (n > 0),
    updated_at         timestamptz not null,
    primary key (tenant_id, service_client_id, day, measure),
    foreign key (tenant_id, service_client_id) references iam.service_client (tenant_id, id)
  );
  call platform.protect_tenant_table('platform.service_client_usage');
  -- the purge asks for a tenant's oldest day
  create index service_client_usage_day on platform.service_client_usage (tenant_id, day);
  -- DELETE: the 90-day purge
  grant select, insert, update, delete on platform.service_client_usage to crm_app;
  comment on table platform.service_client_usage is
    'M12-16/PADR-044: calls per service client, UTC day and measure (totals and stable error codes); kept 90 days.';
end
$m12_16$ language plpgsql;

create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 75';

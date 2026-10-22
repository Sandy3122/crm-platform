-- Write the migration here. Expand/contract only (PADR-025).

-- S17-08: the idempotency clean-up finds a tenant's expired records by expiry (additive, no table rewrite).
create index if not exists idempotency_record_expires_idx
  on platform.idempotency_record (tenant_id, expires_at);

-- Every migration replaces this function with its own number (a test keeps it equal to the latest file).
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 4';

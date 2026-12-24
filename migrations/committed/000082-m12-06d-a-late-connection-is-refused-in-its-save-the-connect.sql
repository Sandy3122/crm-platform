--! Previous: sha1:4730e8084c40b30044c40d1a46bad42f99e1b257
--! Hash: sha1:0e89e66399415b3a494e5b5d5195490c1878c860
--! Message: M12-06d a late connection is refused in its save: the connector reads the claim and the clinic

-- Write the migration here. Expand/contract only (PADR-025).

-- M12-06d (PADR-031, 041): the transaction that saves a WhatsApp or Meta connection asks whether the clinic is open and the work still
-- held. It runs as crm_connector, which may read neither today.
--  * platform.tenant: `state` and `moved_out_at` beside `id` and `kind` (000078). The policy tenant_self shows the clinic's own row only.
--  * platform.work_item: the three columns the claim is recognised by, nothing about what the work is or for whom. The policy
--    tenant_isolation shows the clinic's own items only; it needs no right on `tenant_id`.
--  * Reading only: no row lock and no write; `for update`, `for share` and `for key share` stay refused (they need UPDATE).
-- Expand only and re-runnable. Older code works on unchanged.
-- Each grant takes ACCESS SHARE on its table until commit; no request or claim waits for it. lock_timeout only stops it from queuing
-- behind a parallel ACCESS EXCLUSIVE.
set local lock_timeout = '5s';

grant select (id, state, attempt) on platform.work_item to crm_connector;
grant select (state, moved_out_at) on platform.tenant to crm_connector;

-- SUPPORTED_SCHEMA {min: 82, latest: 82}: the new code reads through these grants.
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 82';

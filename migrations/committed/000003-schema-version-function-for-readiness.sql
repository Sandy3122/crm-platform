--! Previous: sha1:0505824d1c2e24e5a09b64bc0d3bf79f69b8260a
--! Hash: sha1:18537f0345d1690a5e0967c63c4cfc57e09a9c3d
--! Message: schema version function for readiness

-- Write the migration here. Expand/contract only (PADR-025).

-- Schema version for readiness (S17-06, PADR-055 F as amended): the API reports ready when the database
-- is reachable and its schema version is inside the range this build supports. Every migration that is
-- committed replaces this function with its own number; a test keeps it equal to the latest migration file.
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 3';
revoke all on function platform.schema_version() from public;
grant execute on function platform.schema_version() to crm_app;

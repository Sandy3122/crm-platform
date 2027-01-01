--! Previous: sha1:e1d1a45ff2545f8ae8832e5b8d4809f30c3bba8f
--! Hash: sha1:bacc6ef4b53bd79d3e7b2397131bd2a48220c9a4
--! Message: raise schema version to 113

-- Write the migration here. Expand/contract only (PADR-025).

-- ============================================================================================================================
-- Schema 113 (SUPPORTED_SCHEMA { min: 108, latest: 113 }). 000112 (M15-TPL-E, the template category guard) did not raise
-- platform.schema_version(), so the database still answers 111. This migration only raises it; it changes no table and no data.
-- 112 and 113 add no column the build gates on: the running release (latest 111) keeps working until the new one replaces it.
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 113';

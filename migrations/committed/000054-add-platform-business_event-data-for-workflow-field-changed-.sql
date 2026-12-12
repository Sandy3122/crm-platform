--! Previous: sha1:f2b2d9c4cc7f9869f254fcc9e47c353097c211ce
--! Hash: sha1:ceb35e591621b2054a43d3289ec417525af781c7
--! Message: Add platform.business_event.data for workflow field-changed trigger filters

-- Write the migration here. Expand/contract only (PADR-025).

set local lock_timeout = '5s';

-- ---------------------------------------------------------------------------------------------------------------
-- M9-02: a workflow trigger can be filtered to "only when field X changed". The field-changed events now say WHICH
-- fields changed, so the engine can match the filter. Expand only: one new nullable column on the shared event table
-- (metadata-only, no rewrite, no default to compute). Null for every event that has nothing to add.
--
-- The column is small and coded: ids and codes only (today `{"changedFields": ["<entity>.cf_<32 hex>", ...]}`),
-- never a value, free text or personal data, the same rule as the rest of the event (PADR-005, thin events). The
-- table-level grant stays `select, insert` to crm_app and already covers a new column.
--
-- This build writes the column on every custom-field change and the workflow consumer reads it for every event, so
-- SUPPORTED_SCHEMA moves to {min: 54, latest: 54} (the M9-11 rule: a column used unconditionally raises `min`).
-- ---------------------------------------------------------------------------------------------------------------
alter table platform.business_event add column if not exists data jsonb;
comment on column platform.business_event.data is
  'Small and coded: ids and codes only, never a value, free text or personal data (M9-02).';

-- M9-02: the schema this migration leaves behind, the next after 000053. Its own statement (matching 000053).
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 54';

-- Write the migration here. Expand/contract only (PADR-025).
--
-- M15-DEL1 (PADR-107, amends PADR-029; owner 2026-12-31): a business admin deletes a Location or an automation. Unused: it is
-- erased. Used: the delete answers 409 `in_use` with counts, and "move and delete" moves every current record to a replacement
-- first. History rows are never moved: they keep the old name as a label and their reference becomes NULL. The one helper
-- (src/platform/deletion) sets the history references to NULL and writes the label before the delete. Every foreign key stays
-- NO ACTION, so a reference the helper does not know makes the delete fail (409 `in_use`, kind `other`), never a silent loss.
--  * Labels (nullable text, no backfill): inbound.message_attempt.location_name, platform.booking.location_name (a past booking
--    moved to the replacement keeps the old Location's name), platform.workflow_run.workflow_name.
--  * platform.workflow_run.workflow_id: DROP NOT NULL (a run of a deleted automation keeps its name, not its id).
--  * Grants to crm_app: DELETE on the Location and its settings tables and on platform.workflow; the history columns the helper
--    writes (message_attempt.location_id/location_name); the default Location of a pending Meta page request (a move).
--    DELETE (never UPDATE) on platform.workflow_version: a deleted automation's published versions go with it (owner,
--    2026-12-31; tools/checks/db-catalog.ts lists it as NO_UPDATE).
--  * The change feed's origin list grows by `settings_move` (a move writes feed entries, no business event, no webhook).
--  * (tenant_id, reference) indexes for the counted references that have none.
--  * platform.rv_workflow_run_fact shows workflow_name (appended), so the automation report keeps a deleted automation's name.
-- Expand only and re-runnable. Schema 109 code never reads or writes the new columns; the delete routes ask
-- `platform.schema_version() >= 110` first (deletionReady) and answer 503 below it, so SUPPORTED_SCHEMA.min stays 108.
-- Locks: ADD COLUMN without a default and DROP NOT NULL change the catalogue only; each CHECK is added NOT VALID and validated.
-- The indexes are built here, not concurrently: every deployment holds one small business (as 000109).
set local lock_timeout = '5s';

-- ---- history labels --------------------------------------------------------------------------------------------------------
alter table inbound.message_attempt add column if not exists location_name text;
alter table platform.booking add column if not exists location_name text;
alter table platform.workflow_run add column if not exists workflow_name text;
alter table platform.workflow_run alter column workflow_id drop not null;

do $m15_del_checks$
begin
  if not exists (select 1 from pg_constraint where conname = 'message_attempt_location_name_len') then
    alter table inbound.message_attempt add constraint message_attempt_location_name_len
      check (length(location_name) between 1 and 200) not valid;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'booking_location_name_len') then
    alter table platform.booking add constraint booking_location_name_len
      check (length(location_name) between 1 and 200) not valid;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'workflow_run_workflow_name_len') then
    alter table platform.workflow_run add constraint workflow_run_workflow_name_len
      check (length(workflow_name) between 1 and 200) not valid;
  end if;
end
$m15_del_checks$;
alter table inbound.message_attempt validate constraint message_attempt_location_name_len;
alter table platform.booking validate constraint booking_location_name_len;
alter table platform.workflow_run validate constraint workflow_run_workflow_name_len;

-- ---- the change feed's origin: `settings_move` -----------------------------------------------------------------------------
alter table platform.change_entry drop constraint if exists change_entry_origin_check;
alter table platform.change_entry add constraint change_entry_origin_check
  check (origin in ('user', 'integration', 'automation', 'assistant', 'sync', 'system', 'restore', 'migration', 'import',
                    'parameter_change', 'settings_move')) not valid;
alter table platform.change_entry validate constraint change_entry_origin_check;

-- ---- grants ----------------------------------------------------------------------------------------------------------------
grant delete on platform.location, platform.location_locale, inbound.contact_time_window, platform.workflow to crm_app;
grant delete on platform.workflow_version to crm_app;
grant update (location_id, location_name) on inbound.message_attempt to crm_app;
grant update (default_location_id) on inbound.meta_page_request to crm_app;

-- ---- indexes for the counts ------------------------------------------------------------------------------------------------
create index if not exists message_attempt_location_idx
  on inbound.message_attempt (tenant_id, location_id) where location_id is not null;
create index if not exists platform_inquiry_location_idx on platform.inquiry (tenant_id, location_id);
create index if not exists role_assignment_location_idx
  on iam.role_assignment (tenant_id, location_id) where location_id is not null;
create index if not exists unite_window_state_location_idx on platform.unite_window_state (tenant_id, location_id);
create index if not exists meta_page_connection_location_idx
  on inbound.meta_page_connection (tenant_id, default_location_id) where default_location_id is not null;
create index if not exists meta_page_request_location_idx
  on inbound.meta_page_request (tenant_id, default_location_id) where default_location_id is not null;
create index if not exists notification_type_workflow_idx
  on platform.notification_type (tenant_id, workflow_id) where workflow_id is not null;
create index if not exists notification_type_location_location_idx
  on platform.notification_type_location (tenant_id, location_id);
create index if not exists rollup_location_idx on platform.rollup (tenant_id, location_id);
create index if not exists rollup_dirty_location_idx on platform.rollup_dirty (tenant_id, location_id);

-- ---- the automation report keeps a deleted automation's name ---------------------------------------------------------------
create or replace view platform.rv_workflow_run_fact with (security_invoker = true) as
  select tenant_id, id, workflow_id, workflow_version, entity_type, entity_id, origin, chain_depth, state, reason, created_at,
         updated_at, setup_id, workflow_name
    from platform.workflow_run;

-- ============================================================================================================================
-- Schema 110 (SUPPORTED_SCHEMA { min: 108, latest: 110 }): the delete routes run only once `platform.schema_version() >= 110`.
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 110';

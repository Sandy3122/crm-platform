--! Previous: sha1:73afc71b98381a298e4409ed1f75160ef941ebfc
--! Hash: sha1:215a72a55ee1201a26e9f8fd6d703858ecb58272
--! Message: outcome_unknown work-item state and meta_category grant (schema 11)

-- S17-23: add outcome_unknown state to work_item (PADR-049, A3 gap).
-- Expand only: existing states unchanged; the new state is added to the check constraint.

-- One ALTER takes the lock once; NOT VALID skips the scan of the whole table, which is safe because the new list
-- holds every value the old (already checked) list allowed. New rows are checked. Validate in a later migration
-- (it takes only a light lock): alter table platform.work_item validate constraint work_item_state_check;
set local lock_timeout = '5s';
alter table platform.work_item
  drop constraint if exists work_item_state_check,
  add constraint work_item_state_check
    check (state in ('ready', 'claimed', 'done', 'failed', 'dead', 'dropped', 'outcome_unknown')) not valid;

-- Schema version bump (S17-23 gap fix: the pending migration must replace the version function with its number).
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 11';

-- S17-26: the app records the category Meta reports for a template (PADR-048). Expand only: one more updatable
-- column; the effective category is a generated column, so the database recomputes it. No other column changes.
grant update (meta_category) on inbound.whatsapp_template to crm_app;

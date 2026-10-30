-- S17-23: add outcome_unknown state to work_item (PADR-049, A3 gap).
-- Expand only: existing states unchanged; the new state is added to the check constraint.

-- Drop and recreate the check constraint (cannot ALTER CHECK in PostgreSQL).
alter table platform.work_item drop constraint if exists work_item_state_check;
alter table platform.work_item add constraint work_item_state_check
  check (state in ('ready', 'claimed', 'done', 'failed', 'dead', 'dropped', 'outcome_unknown'));

-- Schema version bump (S17-23 gap fix: the pending migration must replace the version function with its number).
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 11';

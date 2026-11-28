-- M6-02 (PADR-074, PADR-082 point 5): a new terminal work-item state `withheld` for the completion and delivery
-- fence — a handler that finishes but whose result is held back because the starting Membership is gone by the
-- time it completes. (PADR-074's "the kind's permission again" is not built here: no WorkKind field declares a
-- permission to re-check today; the fence re-checks Membership only. Open for a later task if a kind needs it.)
-- Expand only: existing states unchanged; the new state is added to the check constraint only. The
-- `work_item_finished` partial index is left as `where state in ('done', 'dropped')` (000001): nothing reads it
-- today (no pruner exists yet, migration-reviewer 2026-11-28), and rebuilding it non-concurrently would take an
-- ACCESS EXCLUSIVE lock on the live work queue for the whole build. When a pruner needs `withheld` in it, add a
-- second, wider index with `create index concurrently` in its own `--! no-transaction` migration instead.

set local lock_timeout = '5s';

alter table platform.work_item
  drop constraint if exists work_item_state_check,
  add constraint work_item_state_check
    check (state in ('ready', 'claimed', 'done', 'failed', 'dead', 'dropped', 'outcome_unknown', 'withheld'))
    not valid;

create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 41';

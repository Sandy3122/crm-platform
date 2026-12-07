# Runbook: reporting numbers look stale or wrong (PADR-052)

Numbers on dashboards come from rollups. A change marks a rollup key dirty; one recompute per key refreshes it. A nightly
rebuild (02:00 UTC, last three months) is the safety net; a full rebuild repairs everything after a restore or migration.

A weekly full rebuild (Sunday 01:00 UTC, every month) repairs changes to months older than the nightly's three (an undone
attendance, a moved invoice, a long rebook chain), so a manual `all` rebuild is needed only when the numbers cannot wait for
Sunday. Each tenant has one perpetual item of kind `reporting.weekly_full_rebuild` (pool d, re-armed by itself; the worker
fills in new tenants every hour). It only queues the normal `all` rebuild; pool (d) runs one item per tenant at a time, so it
never runs beside the nightly. A week missed while the workers were down is made up once when they return.

## Alerts

| Event code | Meaning | First look |
|---|---|---|
| `reporting.dirty_stale` | the oldest waiting recompute is older than 15 minutes | pool (d) workers running? `work_oldest_due_age_ms{pool=d}`; `reporting_oldest_dirty_age_ms` |
| `reporting.recompute_stalled` | a tenant has recomputes waiting 30+ minutes and none finished in 30 minutes | dead letters for `reporting.rollup_recompute` (owner `platform_operations`); a statement timeout (30 s) on a heavy key |
| `reporting.schedule_arm_failed` | arming the nightly or weekly rebuild failed for `count` tenants this hour (the others were armed) | database reachable from the worker? the worker's own error log at that time; the next hourly pass retries |

## Steps

1. Is pool (d) alive? Worker logs `worker.started`; metric `work_outcome_total{pool=d}` moving.
2. Dead or retrying items of kind `reporting.rollup_recompute`? Fix the cause (a view that no longer compiles, a timeout) and
   release them from the dead letters.
3. Numbers wrong but nothing stale (for example after a restore): queue a full rebuild for the tenant with
   `reporting.enqueueRebuild(tx, 'all', correlationId)` (an operator command; it reads state, emits no events).
4. The rebuild is one transaction with a 30 s statement limit per statement; a tenant with very many keys may need the
   `recent` scope first, then `all` in off-hours.

## Not covered yet

A rollup definition-version change keeps serving the old rows until the rebuild; the version switch arrives with the
dashboards (M7).

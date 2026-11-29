# M7 Reporting and dashboards: close note (backend half)

Written 2026-11-30. M7 is **partly built**: the backend of dashboards 1 to 4 and 8 and the referral report are in `main`;
the screens, ad-level attribution, activity by origin, revenue, lifetime value and the custom-field breakdowns are not.
`prod` is not released. Plan and evidence per task: `docs/build/TASKS-M7.md`.

## What is in `main` (PRs 105 to 116, all merged after the full suite)

| Task | What | Independent review (2026-11-30) |
|---|---|---|
| M7-02 | `GET /v1/reports/funnel`: by Location and month, "data as of", pending cells, revenue switch | proven |
| M7-03 | `GET /v1/reports/funnel/cells`: the records behind a cell, through the Inquiry list's own rules (A6 gap a) | proven (route) |
| M7-04 | `GET /v1/reports/referrals`, `POST .../{month}/close` | partly: the patient list through the list API has no test; adjustment reason, frozen Booking ids and revenue per referrer are not built |
| M7-05 | `GET /v1/reports/portfolio` (A6 gap j) | proven |
| M7-06 | `GET /v1/reports/queues`: day-one queues through a source registry | partly: counts are proven against tables, not the real list endpoints |
| M7-07 | `funnel_source` rollup and `GET /v1/reports/funnel-by-source` | partly: maturity is cohort age, not "share still open" (PADR-052); null source proven on seeded rows only |
| M7-08 | `GET /v1/reports/outcomes` | partly: compared with the live view, not the list API; lost-reason categories wait for a view change |
| M7-09 | A6.9 and A6.10: a hand-counted world on the real commands | partly: closes gap (h) not (e); one date set by SQL |
| M7-10 | report cache key and ETag/304 on the four stored reports | partly: four of eight routes; no cache store |
| M7-11 | `GET /v1/reports/workflows` | proven |
| hotfix | the close route checks the CSRF token before its path (PR 109) | full suite green |

Every route applies the viewer's permissions and Location scope on read; revenue is omitted on every path (a platform
switch that is off, then `revenue.view` per Location); every report says "data as of" (the drill-down is a record list);
ids, counts and codes only. Each route had an `isolation-auditor` pass; the high or medium findings were fixed before merge
(the paging cursor of the drill-down leaked hidden ids; the portfolio read now checks the Membership inside each tenant's
own transaction; a validator no longer moves for a Location the viewer cannot see; the queue counts follow the lists).

## Not built, and why

- **M7-12 custom-field breakdowns, M7-15 views (activity by origin, ad-level attribution, lost-reason categories, definition
  version switch, indexes) and M7-16 (link method, unattributed row, lifetime value):** each needs a migration. The M6 session
  owns `migrations/current.sql`; these wait for a free slot after its migration 000042. M7-16 also waits for Q-018.
- **M7-13 and M7-14, the Reports screens:** not started. The nav item `reports` shows "coming soon".
- **A6 gap (e)** (keys for old values the source no longer shows) and the invoice source (stub until Q-018) stay open.

## A6

Stays **PARTIAL**. Closed in M7: (a) the live drill-down route, (j) the portfolio viewer list, (h) real sources except the invoice.
Built in part: (b) the key and validator without a store, (c) the source split, cohort and age. Open: (d), (e), (f), the invoice
source. The proof file runs five times green (A6, reporting schedule and Inquiry reporting: 60 tests each run).

## Owner list

1. **Q-018:** how revenue shows before the finance link is verified (hidden, "estimated", the tenant's choice). Nothing turns the
   platform switch on; a decision record (next free PADR number) is needed first.
2. The own-words check "Analytics" (MASTER_PROMPTS 266) was not asked: recorded as not counted.
3. Whether to build a server-side report cache store now (no measured need) or later.
4. A free migration slot (after 000042) for M7-12, M7-15 and the indexes named below.
5. Indexes found by the audits: `platform.workflow_run (tenant_id, created_at)` for the workflow report; a partial index on dead and
   unknown-outcome `platform.work_item` rows for the queues hub. Measured-trigger items.
6. `GitGuardian` was still "pending" when PR 114 was merged; it finished green. From PR 115 on, each merge waited for it.
7. Gaps the audits left as lows: the funnel keys for a lead created near a month boundary and booked in another time zone wait for
   the nightly rebuild; a cell never computed has no row (so it is absent, not pending); an ETag is also set on a request that later
   errors; the thread queue copies the list's visibility rule instead of sharing one predicate.

Next: the Reports screens (M7-13, M7-14) on this backend, then M7-15 and M7-12 when the migration slot is free.

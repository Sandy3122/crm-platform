# M7 Reporting and dashboards: close note

First written 2026-11-30; **rewritten 2026-12-07 from `main` at 13d9f9d**, after the independent milestone review.
Plan and evidence per task: `docs/build/TASKS-M7.md`.

**Readiness (2026-12-07): M7 is DONE WITH NAMED GAPS.** Every M7 task is done and merged into `main`. A6 is
**PARTIAL**: criteria (1), (2), (4), (6), (7) and (8) pass, with (1) and (4) proven by claim-level concurrency (held-open
claims, not separate worker processes) and a simulated restore; (3) and (5) pass only on the invoice proof stub,
because the real invoice source waits for the finance link (Q-018, PADR-087). The named gaps are in section 3.
**No `prod` release:** the owner decided on 2026-12-07 to hold `prod`; no `prod` branch and no `release/M7` tag until
M1's A2 and A11 decisions are settled (section 5).

## 1. What is in `main`

| Task | What | Review |
|---|---|---|
| M7-02 | `GET /v1/reports/funnel` | proven |
| M7-03 | `GET /v1/reports/funnel/cells`: the records behind a cell (A6 gap a) | proven (route) |
| M7-04 | referral report and the monthly close | partly: the patient list through the list API has no test; adjustment reason, frozen Booking ids and revenue per referrer not built |
| M7-05 | portfolio across tenants (A6 gap j) | proven |
| M7-06 | operational queues hub | partly: counts proven against tables, not the list endpoints |
| M7-07 | funnel by source (activity, cohort) | partly: maturity is cohort age, not "share still open" (PADR-052) |
| M7-08 | outcomes | partly: compared with the live view, not the list API |
| M7-09 | A6.9 and A6.10 on the real commands | partly: closes gap (h) except the invoice, not (e) |
| M7-10 | ETag/304 on the stored reports | partly: key and validator only; no cache store |
| M7-11 | workflow run analytics | proven |
| M7-12 | `GET /v1/reports/breakdown/inquiries`: one choice or yes/no field by value | done 2026-12-07. ETag/304 and a 503 at the 10 s limit (PR #142, which fixed the old 500 and the missing cache key); the index rebuild when a field becomes filterable (PR #150); the published read view `platform.rv_field_value` (PR #151, migration 000049); the held-breakdown audit row `inquiry.held_breakdown_read` and the route in the A1 route list (PR #155). `isolation-auditor`: no high or medium |
| M7-13, M7-14 | the Reports screens: funnel, by source, drill-down, outcomes, referral report with close, queues, workflows | `ui-reviewer`: fixes applied |
| M7-15 | migrations 000043, 000044 and 000049: ad-level attribution, activity by origin, lost leads by reason and by workflow version, the version switch (A6 gap d), ad names from Meta at read time, the custom-field read view | done on the simulator. The attribution and activity-by-origin screens exist. Live Meta `ads_read` is not verified; campaign and ad set names are not built |
| M7-16 | the link-method split, the unattributed revenue row and lifetime value, hidden behind the revenue switch (PADR-087) | done, built 2026-12-05, merged in PR #141 with migration 000046 (views only) |
| M7-17 | A6 re-run and this close | done 2026-12-07: A6 five times, 57 of 57 each run; the reports set 189 of 189 |

A1 cross-tenant coverage for the reports: `test/proofs/a1-m7-coverage.test.ts` and `test/proofs/a1-m7-routes.test.ts`.
The route list is read from `api/openapi.yaml`, and the breakdown route joined it on 2026-12-07 (PR #155).

Every route applies the viewer's permissions on read, and Location scope where the data has one; revenue is omitted
on every path (a platform switch that is off, then `revenue.view`); every report says "data as of"; ids, counts and
codes only.

## 2. Reviews

The independent reviewer judged M7-02 to M7-11 on 2026-11-30. `ui-reviewer`, `migration-reviewer` and
`isolation-auditor` ran on M7-12 to M7-16 as each was built. **The independent milestone review ran on 2026-12-07:
CLOSE WITH NAMED GAPS.** Its findings are applied here and in `docs/build/TASKS-M7.md` (M7-12 and M7-17 flipped to
done with their acceptance boxes; this note rewritten; gap (e) raised to MEDIUM).

## 3. A6 and the named gaps

A6 stays **PARTIAL**. Closed in M7: (a) the live drill-down route, (j) the portfolio viewer list, (h) real sources
except the invoice, (c) the source split, cohort, ad-level attribution, activity by origin, the unattributed row, the
link-method split and lifetime value. Built in parts: (b) key and validator without a store; (d) the version switch
(A6.13 and `test/reports-version-switch.test.ts`, not yet run end to end with a real version-2 kind).

Named gaps:
1. **Live Meta:** `ads_read` on a real Page token is not verified; campaign and ad set names are not built.
2. **Gap (e), MEDIUM:** keys for old values the source no longer shows. The nightly repair covers only the last 3
   months (`src/platform/reporting/engine.ts:28`, `RECENT_MONTHS = 3`, used at 289-292), so a change to an older month
   (a reschedule beyond adjacent months, an invoice moved to another booking, a rebook chain longer than one hop, an
   undone attendance) is fixed only by a manual `all` rebuild. Owner item 1 below.
3. **Gap (f):** separate worker processes and a real restore (list (b), needs AWS).
4. **Gap (i):** the criterion 8 check is a Vitest test, not a `tools/checks` gate.
5. **"Data as of" coverage:** no test asserts `data_as_of` on lifetime-value or on the breakdown, and no browser test
   checks it on the funnel-by-source and referral screens (the screens pass it).
6. **Screens not built:** the portfolio, the two money reports, the breakdown and the cell drill-down.
7. **The invoice source** is a proof stub until the finance link is verified (Q-018, PADR-087), so criteria (3) and
   (5) rest on the stub.

## 4. Owner list (recommendation first)

| # | Decision | Recommendation |
|---|---|---|
| 1 | **A periodic full-rebuild trigger for reports** (gap (e)): today an older change waits for a manual `all` rebuild | Schedule a full rebuild per tenant at a quiet time (for example weekly), or on a measured trigger |
| 2 | **Before `release/M7`: PADR-085 point 3c** asked for its own `report_timeout` problem code and a log line when a breakdown read stops at 10 s. Built: the generic 503 `database_unavailable` with `Retry-After`, and no log line | Accept as built (a new code trips the `oasdiff` gate, and the answer to the caller is the same), or build it |
| 3 | The heading of PADR-085 (`05f` §19, line 1827) still says PROPOSED, though its status line says ACCEPTED 2026-11-30 | Let the agent correct the heading at the next decision edit (an agent does not edit `05f` without your word) |
| 4 | Revenue stays hidden until the finance link is verified (Q-018 answered 2026-11-30, PADR-087) | Nothing to decide now; the switch stays off |
| 5 | The own-words check "Analytics" was not asked: recorded as not counted | No action |
| 6 | A server-side report cache store | On a measured need only |
| 7 | Referrer names in the referral report: no API returns them, so the screen says "Referrer 1, 2, ..." | Return a display name to viewers who may read the Contact |
| 8 | "Close a month of the referral report" on the confirm list in `docs/ui/DESIGN_SYSTEM.md` | Confirm |
| 9 | `stage_change` and `referrer_change` have no `(tenant_id, changed_at)` index | Add with the next migration slot, if a report reads them by time |

**Decided 2026-12-07 (the owner: "take the recommended decision")**

1. Weekly: work kind `reporting.weekly_full_rebuild`, Sunday 01:00 UTC per tenant, queuing the normal `all` rebuild. **Merged as PR #159**: an older month that went wrong is now repaired within a week without a manual rebuild.
2. Accepted as built (`05f` §19.1 note on point 3c).
3. Done: the heading reads ACCEPTED 2026-11-30.
4-6. No action, as recommended.
7. Built and **merged as PR #161**: the referral report shows a referrer's name only to a viewer who may open that Contact; a held, erased, merged or retired referrer gets no name for anyone. The Contact read rule is now one function (`contactReadable`), re-audited with no high or medium finding. Not covered by a test: the retired-referrer filter (no isolation risk).
8. Confirmed.
9. The next free migration slot.

Closed since the 2026-11-30 note: the breakdown's 500 and missing cache (PR #142); the index backfill (PR #150);
PADR-085 is ACCEPTED and its interim read view is fulfilled by migration 000049 (PR #151); the A1 report-route
coverage exists (`a1-m7-coverage`, `a1-m7-routes`); M7-16 is built; migrations 000043 and 000044 are confirmed.

## 5. Release

**The owner decided on 2026-12-07 to hold `prod`.** No `prod` branch and no `release/M7` tag until M1's A2 and A11
decisions are settled. Deploying to AWS stays the owner's action.

## 6. Next

1. The owner's answers to items 1 to 3 above.
2. When `prod` is released: `release/M7` with the other finished milestones, in order.
3. Later, not M7: the screens in gap 6, the live finance proofs (Q-018), live Meta names, and a `tools/checks` gate
   for A6 criterion 8.

# M7 Reporting and dashboards: close note

Written 2026-11-30. M7 is **built except what needs the owner or a later migration**. The backend (M7-02 to M7-11, M7-15), the
migrations 000043 and 000044 and the Reports screens (M7-13, M7-14) are in `main`. `prod` is not released. Plan and evidence per task:
`docs/build/TASKS-M7.md`.

## What is in `main` (PRs 105 to 125; every one merged after its tests, and the full backend suite or the full browser suite)

| Task | What | Independent review |
|---|---|---|
| M7-02 | `GET /v1/reports/funnel` | proven |
| M7-03 | `GET /v1/reports/funnel/cells`: the records behind a cell (A6 gap a) | proven (route) |
| M7-04 | referral report and the monthly close | partly: the patient list through the list API has no test; adjustment reason, frozen Booking ids and revenue per referrer not built |
| M7-05 | portfolio across tenants (A6 gap j) | proven |
| M7-06 | operational queues hub | partly: counts proven against tables, not the list endpoints |
| M7-07 | funnel by source (activity, cohort) | partly: maturity is cohort age, not "share still open" (PADR-052) |
| M7-08 | outcomes | partly: compared with the live view, not the list API |
| M7-09 | A6.9 and A6.10 on the real commands | partly: closes gap (h) not (e) |
| M7-10 | ETag/304 on the stored reports | partly: key and validator only; no cache store |
| M7-11 | workflow run analytics | proven |
| M7-13 | the Reports screen: funnel, by source, drill-down | `ui-reviewer`: no high or medium |
| M7-14 | outcomes, referral report with close, queues, workflows on the screen | `ui-reviewer`: fixes applied |
| M7-12 | `GET /v1/reports/breakdown/inquiries`: one choice or yes/no field by value | `isolation-auditor`: no leak, two mediums fixed; milestone review not yet run |
| M7-15 (part) | migration 000043; ad-level attribution; activity by origin; ETag/304 | `migration-reviewer` and `isolation-auditor`: fixes applied |
| M7-15 (part 2) | migration 000044; lost leads by reason code and by workflow version (`GET /v1/reports/lost-reasons`) | `migration-reviewer` (SQL fine, tests updated) and `isolation-auditor` (no leak; two mediums fixed) |
| M7-15 (part 3) | migration 000049 (view `rv_field_value`, choice and yes/no only); ad names from Meta at read time on the attribution report and screen (PR #151, 2026-12-07) | `migration-reviewer` COMMIT, `isolation-auditor` twice (two mediums fixed), `ui-reviewer` (two mediums fixed) |

The first nine rows were judged by an independent reviewer on 2026-11-30 (`independent-reviewer`); M7-13, M7-14 and M7-15 by
`ui-reviewer`, `migration-reviewer` and `isolation-auditor`. The independent milestone review has not been re-run over
M7-13 to M7-15: run it before calling M7 done.

Every route applies the viewer's permissions on read, and Location scope where the data has one (the workflows report and some queues need
tenant-wide rights instead of a Location scope); revenue is omitted on every path (a platform switch
that is off, then `revenue.view`); every report says "data as of"; ids, counts and codes only.

## Not built, and why

- **M7-12 custom-field breakdowns: BUILT (PR 125) but not as PADR-034 asks.** `GET /v1/reports/breakdown/inquiries` reads the
  derived `platform.field_value_index` live, not a published read view. The one-breakdown-per-user guard is built (429 `rate_limited`). Not built: a cache under
  the PADR-052 key (the answer is `no-store`), a problem code for a read cancelled at 10 s (it answers 500). Because 05e:277 (accepted)
  lets breakdowns run on the primary only with the guard AND the cache, main is in breach of it until the owner decides PADR-085.
  No screen shows the breakdown, the attribution report or activity by origin. See the owner list.
- **M7-15, the part not built:** (the version switch of A6 gap d is built and merged into `main` 2026-12-04; its table rides in the pending migration, not a number of its own: see the task file; the outcomes report can
  now gain the lost split by raising its kind's version); ~~ad NAMES (fetched from Meta at read time)~~ **built 2026-12-07 (PR #151) on the simulator; live Meta `ads_read` unverified; campaign and ad set names not built.** The published custom-field read view is built too (migration 000049). Built since the first close note: lost-reason CODE (the table has
  no category column) and workflow id/version on `rv_funnel_inquiry`, with their own report. The automation close that sets the
  workflow is M6's and not built, so the workflow split is proven with a direct update of the row, not the real command.
- **M7-16 link method, unattributed revenue row, lifetime value:** needs a migration and the owner's answer on Q-018 (how revenue
  shows before the finance link is verified). Built-but-hidden is not started.
- **A6 gap (e)** (keys for old values the source no longer shows) and the invoice source (stub until Q-018) stay open.

## A6

Stays **PARTIAL**. Closed in M7: (a) the live drill-down route, (j) the portfolio viewer list, (h) real sources except the
invoice. Built in part: (b) key and validator without a store, (c) the source split, cohort, ad-level attribution and activity
by origin. Open: (d), (e), (f), the invoice source.

## Owner list

1. **Q-018 ANSWERED 2026-11-30:** revenue stays hidden until the finance link is verified (PADR-087, accepted). M7-16 is built behind the switch.
   (Was: how revenue shows before the finance link is verified.) Nothing turns the
   platform switch on until the finance link is verified.
2. The own-words check "Analytics" was not asked: recorded as not counted.
3. A server-side report cache store: now, or on a measured need.
4. **Referrer names in the referral report:** no API returns them, so the screen says "Referrer 1, 2, ..." in table order. Decide:
   the API returns a display name for viewers who may read the Contact, or a stable label.
5. **"Close a month of the referral report"** added to the list of actions that ask first (`docs/ui/DESIGN_SYSTEM.md`): confirm. The Close
   button shows to anyone who can read the report because the client has no permission source; the server answers 403.
6. **Migrations 000043 and 000044 CONFIRMED by the owner 2026-11-30** (committed earlier under the session-wide go-ahead, after
   `migration-reviewer`).
7. Known load flakes (pass alone): `test/workflow-lifecycle.test.ts` "a run started on version 1 keeps running version 1..." (M6; it
   seems to rely on a consumer finishing before the republish) and the A1 "404 timing within noise" test under heavy load; seven
   Playwright tests in a full run. In a git worktree whose `node_modules` is a link, fonts answer 403 and one console-error test fails.
8. Indexes: `workflow_run (tenant_id, created_at)` and the `work_item` dead-items index are in 000043 (plain, acceptable only
   while nothing is deployed). `stage_change` and `referrer_change` have no `(tenant_id, changed_at)` index.
9. Gaps the audits left as lows: tasks created and changes of an origin that emits no event refresh with the nightly rebuild (about
   26 hours behind while `pending` is false); a cell never computed has no row (absent, not pending); an ETag is also set on a
   request that later errors; the thread queue copies the list's visibility rule instead of sharing one predicate.

10. **M7-12 deviation ACCEPTED as an interim 2026-11-30 (PADR-085, accepted).** Still to build before the next release to `prod`: a problem
    code for a read cancelled at 10 s, and refusing `filterable` on an existing field until an index backfill exists. Original note: it reads the field index directly instead of a published view (PADR-034 / PADR-052). The proposed amendment is
    PADR-085 (`docs/decisions/05f_*.md` section 19, status PROPOSED); it also names the missing index backfill (a field made
    filterable later undercounts) and that the 10 s limit is per statement; accept it as an interim with a measured trigger, or build the view in a migration.

11. **A1 cross-tenant coverage:** none of the 12 M7 report routes is in an A1 coverage file; each has two-tenant tests in its own test file.
    Add an `a1-m7-coverage` proof if the owner wants one list. Revenue-omitted is tested only on the funnel, portfolio, ETag and A6
    paths; the other routes have no revenue property in their responses (safe by construction, not tested per route).

Next: M7-16 (revenue, hidden; PADR-087); a field picker and screen for the breakdown; the index backfill and a timeout problem code (PADR-085 point 3); then the independent milestone review and
`/stage-close M7`.

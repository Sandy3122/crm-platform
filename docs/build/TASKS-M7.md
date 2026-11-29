# Tasks — M7 Reporting and dashboards (primary reads, "data as of")

Status: BUILD AUTHORISED 2026-11-29 by the owner's session instruction (`/next-task`: "complete 10+ tasks without asking approvals; merge and push allowed"). `plan-approver` returned CHANGES (13 items); all applied below (see "Plan review"). The owner has not signed off the decisions in the owner list below: they stay open and no task answers them. Parallel track: the M6 session owns `migrations/current.sql` (migration 000042 slice), so **every M7 task in the first two slices needs no migration**; migration-bound tasks are listed last and wait. Source: claude/14 §4 M7 (146-155), MASTER_PROMPTS 263-276, PADR-052 (`05d` 178-266, amended by `05e` 85, 277), 034 (`05b` 441-452), 018 (`05a` 555-568), 038 (`05c` 86-110), 036, 040; proof A6 (`docs/status/PROOFS.md` 16, 45-46, 70). Brief from `context-scout`, 2026-11-29. Next decision number: PADR-084 (M6 may take it first; take the next free one).

## Readiness (PADR-073)

A6 is "PARTIAL". Its open gaps and where they close:

| A6 gap | Closes in |
|---|---|
| (a) drill-down through the list API (no live route) | M7-03 |
| (j) portfolio viewer list built by the route | M7-05 |
| (c) cohort and maturity, split by source / provenance | M7-07; link method, unattributed revenue row and lifetime value are migration-bound (M7-16) |
| (d) definition versions: old-version rows keep being served until the new version is complete | M7-15 (needs a "version complete" marker, so a migration) |
| (h) real sources instead of proof stubs | M7-09 (Inquiry, referrer, booking and attendance on real commands; invoice stays a stub until Q-018) |
| (e) keys for old values the source no longer shows | **open**: not built in M7 (see M7-CLOSE) |
| (b) cached reads with a data watermark | M7-10 proves the key only; a server cache store does not exist and is a named gap |
| (f) separate workers, real restore | list (b), not M7 |

Verdict: M7 can start now on the no-migration slice. Nothing is "closed" until its A6 point has a passing test.

## Owner decisions (taken as recommended under the session authorisation)

| # | Decision | Recommendation taken |
|---|---|---|
| 1 | Own-words check "Analytics" (MASTER_PROMPTS 266-267) | **Open.** Not asked: the owner asked for no questions this session. Recorded as not counted; ask when the owner is back |
| 2 | **Q-018: revenue before the Unite finance link is verified** — hidden, shown as "estimated", or the tenant's choice (PADR-018 item 7) | **Open, owner's.** No task answers it. Until decided, revenue is hidden everywhere: the reports routes take a composition-root dependency `revenueVisible` that is `false` and never read from a tenant setting; a test proves a `revenue.view` holder still gets no revenue key. Turning it on needs a decision record (PADR-084 or next free) |
| 3 | Custom-field breakdowns, definition-version switch and lost-reason categories need published views / a marker | Migration-bound (M7-15); wait for a free migration slot after M6's 000042 |
| 4 | Server-side report cache store (does not exist; `src/platform/cache` only builds keys) | M7-10 proves key composition only. A store waits for a measured trigger (AGENTS.md) — owner may overrule |
| 5 | Import review queue (M12) | The queue shows `not_available`, no fake list |
| 6 | Revenue per referrer in the referral report (PADR-052 shows it to `revenue.view` holders and freezes it with the month) | Deferred behind Q-018 and M7-16, not dropped |
| 7 | Hot-record alert, replica | Not M7 |
| 8 | Branching | One branch per task, merged to `main` by pull request after green checks (AGENTS.md) |

## What already exists (do not rebuild)

- `src/platform/reporting/`: engine (dirty keys, recompute, rebuild, nightly), `FUNNEL_ACTIVITY`, `REFERRAL_COUNTS`, `INQUIRY_OUTCOME` kinds, published views `rv_funnel_inquiry`, `rv_invoice_visit`, `rv_inquiry_attendee`, `rv_workflow_run_fact` (000041), read functions `readFunnel`, `drillDownFunnel`, `readPortfolio`, `closeReferralMonth`, `readReferralReport`, `readInquiryOutcomes`, staleness alerts. **No HTTP route** for any of them; no `/reports` screen (nav item exists, shows ComingSoon).
- Permissions: `reports.view`, `reports.portfolio`, `revenue.view`, `referral_report.view`, `referral_report.close`.
- Queues: `GET /v1/integrations/unite/attention`, held conversations list, per-form unmapped answers, work items with `deadLetterOwner` per kind.
- Web: `DashboardSection`, `StatCard`, `DashboardGrid`, `data-table`, `states` patterns; nav item `reports`.

## Rules for every M7 task

- Every read applies the viewer's own permissions and Location scope on read; revenue is OMITTED (never 0) without `revenue.view` for that Location, and entirely while the platform's `revenueVisible` switch is false (owner item 2). Every response carries `data_as_of` (the oldest transaction time shown).
- Counts and ids only; no personal data, names, phone numbers, free text or `ctwa_clid` in rollups, logs, metrics, audit or responses beyond what the normal list API shows the same viewer.
- Time through the platform clock. SQL only through `src/platform/db`. Another tenant's data answers 404 like an unknown one.
- Additive API only (oasdiff); new Problem codes are avoided (reuse `forbidden`, `bad_request`, `not_found`).
- UI tasks: `modern-web-guidance` first, `ui-reviewer` with screenshots (light, dark, right-to-left), tokens, logical properties, i18n for every string, unslop copy, all states (loading, empty, error, partial), lazy-loaded; the entry chunk does not grow; bundle budget 550 kB all JavaScript.
- `npm run ci` before done (known load flakes: rerun alone with `--maxWorkers=2`). Test database for this track: `CRM_TEMPLATE_DB=crm_test_template_m7`. `isolation-auditor` after every route task. Commits of 2 to 3 files, author Seeram Sandeep, no attribution lines.

---

## M7-01 Plan and own-words record
Status: done 2026-11-29 (this file; plan-approver recommendation below).

## M7-02 Reports foundation and the funnel route
Status: done 2026-11-29 (PR #106; Claude Code, session 984bb413) · Depends on: none · Migration: no · Decisions: PADR-052, 040
Steps: `src/platform/http/routes/reports.ts`, registered with the others; `GET /v1/reports/funnel?from&to` (months `YYYY-MM-01`, max 36) over `readFunnel`; response `{ data_as_of, data[] }`, each row marked `pending: true` when a `rollup_dirty` key for its cell is waiting (PADR-052: dashboards mark cells with a pending recompute); one revenue gate helper (`revenueVisible` dependency, default false, plus `revenue.view` per Location) used by every later route; OpenAPI and generated types.
Acceptance: no `reports.view` → 403; Location scope applied; revenue absent for a `revenue.view` holder while `revenueVisible` is false, present only when it is true AND the viewer holds `revenue.view` for that Location; `data_as_of` null when empty; a dirty key marks its cell pending and the real recompute clears it (A6 proof file); `readFunnel` and `readPortfolio` take the revenue switch as a required argument (no default); another tenant's rows never shown; bad range → 400.
Isolation cases: two tenants, two Locations, a waiting recompute in the other tenant. Reviewers: `isolation-auditor` (done: no high; the medium and three lows fixed).
Known gaps (named, not hidden): a cell whose first recompute has not run has no row, so nothing marks it pending; the pending match ignores `dimension` (fine for `funnel_activity`, M7-07 must match it for `funnel_source`).

## M7-03 Drill-down route (A6 gap a)
Status: done 2026-11-29 (Claude Code, session 984bb413) · Depends on: M7-02 · Migration: no · Decisions: PADR-052, 036, 040
Steps: `GET /v1/reports/funnel/cells?location_id&period&step` returning the Inquiry list the cell counts, through `listInquiriesByIds` + `seeable()` + the shared field projection (expose it from the inquiry module instead of the route closure); revenue invoices only under the M7-02 gate.
Acceptance: count of the composed list equals the cell's rollup count for an unrestricted viewer; a held Contact is left out for a non-holder, in for a holder; a viewer with `reports.view` but no `inquiries.view` gets an empty list (not an error that reveals records); hidden fields are not in the response; closes A6 gap (a).
Reviewers: `isolation-auditor`.

Evidence: the route lives in `src/modules/inquiry/routes.ts` (it reuses the module's own `present()` and `seeable()`, so no projection function had to be exported). `test/reports-drilldown-api.test.ts`, 14 tests: the cell list equals the rollup count for an unrestricted viewer; a held Contact is left out for a non-holder and shown to a holder (audit row for the holder, none for a non-holder, no names in it); `reports.view` without `inquiries.view` gets an empty page and no cursor; a hidden custom field is omitted; Location scope on both permissions; two tenants. `isolation-auditor` found a HIGH (the cursor was the last raw candidate id, so a viewer could collect hidden ids); fixed: candidates are cut to the viewer's visible set before paging and the cursor is the last record shown; tests walk a cell at `limit=1` and prove no cursor names a hidden or cross-Location Inquiry (mutation: removing `seeable` fails the held test). Known cost: the whole cell is read from the view on each page (O(cell)); fine until a cell is far larger than a month of one clinic. A6 gap (a) is closed in `docs/status/PROOFS.md`.

## M7-04 Referral report routes
Status: done 2026-11-29 (Claude Code, session 984bb413) · Depends on: M7-02 · Migration: no · Decisions: PADR-052 (`05d` 190-197)
Steps: `GET /v1/reports/referrals?month`; `POST /v1/reports/referrals/{month}/close` with `Idempotency-Key`; patient list opens through the normal list API (no ids beyond what `referral_report.view` allows).
Acceptance: needs `referral_report.view` / `referral_report.close`; current or future month → 400; closing twice → 200 and `closed:false` the second time, and a replay with the same Idempotency-Key returns the first response; a concurrent double close has one winner; a closed month stays as frozen, later changes show as adjustment lines in the next open month; no money fields (revenue per referrer is deferred, owner item 6); two-tenant isolation case.
Reviewers: `isolation-auditor`.

Evidence: `GET /v1/reports/referrals` and `POST /v1/reports/referrals/{month}/close` in `src/platform/http/routes/reports.ts`; `test/reports-referrals-api.test.ts`, 14 tests (counts per referrer split new/existing, "no referrer" as null, `data_as_of` per viewer's Locations, frozen month filtered by Location, +1 line in the next open month, close permission also needed tenant-wide, first-of-month and finished-month checks, one audit row, replay with the same key, concurrent double close with different keys and with the same key, two tenants; mutation: an audit row on every call fails the audit test). `isolation-auditor`: no high; one medium fixed (the adjustment lines named a patient id: now grouped counts only, no ids) and the lows (no-store header on both report GETs, unused import, tests for Location scope of the frozen month and of `data_as_of`). Named gaps: PADR-052 says an adjustment line carries a reason; `referral_report`'s adjustment table has no reason column, so that needs a migration (M7-15). `parseMonth` accepts any old month. Revenue per referrer is deferred (owner item 6).

## M7-05 Portfolio route (A6 gap j)
Status: done 2026-11-29 (Claude Code, session 984bb413) · Depends on: M7-02 · Migration: no · Decisions: PADR-052 (`05d` 218-221)
Steps: `GET /v1/reports/portfolio?from&to`: viewer list built from the principal's own memberships through the existing membership lookup used to switch tenants (no second cross-tenant path), never from the request; `readPortfolio`; revenue never shown while `revenueVisible` is false, and in totals only if visible in every tenant shown.
Acceptance: a principal with memberships in two tenants sees only tenants where they hold `reports.portfolio`; a tenant where they lack it is absent (not "0"); revenue totals absent when any shown tenant hides revenue; currencies never summed; nothing stored or cached; a revoked membership drops its tenant on the next request.
Reviewers: `isolation-auditor` (high attention: cross-tenant read).

Evidence: `GET /v1/reports/portfolio` in `src/platform/http/routes/reports.ts`; `readPortfolio` takes, per tenant, an actor or a `resolve` callback that runs INSIDE that tenant's own transaction (Membership usable, tenant active), so the check and the read are one snapshot; the tenant name is read in the same snapshot, only for a tenant shown. `test/reports-portfolio-api.test.ts`, 16 tests: tenants where the person holds `reports.portfolio` only, absent not empty elsewhere, names, oldest `data_as_of`, totals, no tenant selector (query dropped, a mismatched `x-tenant-id` is 400), Location scope inside a shown tenant, revenue hidden by the switch and with it on only when visible in every tenant shown, one currency at a time, revenue.view at one Location, service client 403, nothing stored (row counts unchanged), and the tenant dropped on the next request after a removed Membership, an expired one, a revoked role assignment, and a suspended tenant. `isolation-auditor`: no high; the mediums fixed (check and read fused into one transaction per tenant, the missing isolation cases written, the Location-scope test made real); the fixed tenant order added. Note for the record: the viewer list comes from `iam.identity_tenant` (the sign-in index) through the new `tenantsToTry` and `usableMembership` in `src/platform/http/session.ts`, which `createSession` also uses (one rule for a usable Membership); `/v1/auth/switch` asks a named tenant directly, so this is a listing path that did not exist, safe because the Membership under row-level security still decides, and a Membership with no index row is left out (fails closed).

## M7-06 Operational queues hub
Status: done 2026-11-30 (Claude Code, session 984bb413) · Depends on: M7-02 · Migration: no (reads existing tables and routes) · Decisions: PADR-052, 046, 005
Steps: `GET /v1/reports/queues`: counts and the oldest age per queue — needs_attention, missing, possible_rebooking (attention rows), unresolved identity (conversations held for staff, counted AFTER `seeable()` so a count never reveals a held record), unmapped answers (all forms), dead items by owner (through the public functions of `src/platform/work`, kind to `deadLetterOwner`; ids and codes only, no payloads), import review (always `not_available`); each count scoped to what the viewer may open; a link target per queue.
Acceptance: counts equal the numbers of the existing lists for the same viewer; a viewer without access to a queue sees it absent; a held Contact's conversation is not counted for a non-holder; dead items carry only kind, state, error code, age and owner; two-tenant isolation case; works with every queue empty.
Reviewers: `isolation-auditor`.

Evidence: `GET /v1/reports/queues` over a source registry (`src/platform/reporting/queues.ts`): the platform's own sources (sync attention by kind, leads that need attention, unmapped answers, dead items by owner, import review as `not_available`) and the queues modules own (`unresolvedIdentityQueue`, `src/modules/conversation/queues.ts`, wired in `src/app/compose.ts`), so the platform never reads a module's table. A queue the viewer may not open is absent, not zero. The sync, lead, unmapped and dead-item queues need `integrations.view` for the whole tenant, as the lists they point to do (the audit's first medium: a count for a list that answers 403); the dead-letter owners shown are the clinic's (`integrations.view`) and the administrator's (`integrations.manage`), never the platform's or an unknown kind's; the held-thread queue counts by the viewer's Locations. The lead count uses the list's own definition through `countLeadsNeedingAttention` (the list's `total` is that count), so `oldest_at` is exact. `test/reports-queues-api.test.ts`, 12 tests: counts and oldest per queue and kind, the whole-tenant rule, owners and their gates, import review, absent not zero, every queue zero for an empty tenant, two tenants, no payload, 403/401. `isolation-auditor`: no high; mediums fixed except the index below. Named and open: the dead-items count scans the tenant's work items (a partial index on dead and unknown-outcome states belongs in the next migration slot, M7-15, a measured-trigger item); a held thread has no Contact today, so the held-Contact rule in the thread queue is defensive and has no test that can reach it; no test against the real list endpoints and none for the 500 cap; the thread queue copies the list's visibility rule instead of sharing one predicate.

## M7-07 Funnel by source, cohort view and maturity
Status: done 2026-11-29 (Claude Code, session 984bb413) · Depends on: M7-02 · Migration: no · Decisions: PADR-052 (`05d` 183-189), 038, 018
Steps: new rollup kind `funnel_source` (definition version 1), dimension `source_category` (a null source is its own bucket), split by `attribution_provenance` (captured vs imported), read from existing `rv_funnel_inquiry` columns; cohort view (Inquiries by creation month, how many booked and attended since, with maturity in months) beside the activity view; `GET /v1/reports/funnel-by-source` with `?view=cohort`; the inactivity-rule version shown per period. Every Inquiry has a Location, so there is no "unassigned" bucket (`inquiry.location_id` is not null, 000023:103). First touch is write-once, so a source never changes after capture.
Acceptance: the sum over sources (including the null bucket) equals `funnel_activity` inquiries for every month; the kind declares its dirtying events (A6 criterion 8 check passes); a rebuild equals the event-built rows; captured and imported rows are split and add to the total; no revenue; referrer credit never added to source; two-tenant isolation case.
Reviewers: `isolation-auditor`; A6 proof file extended.

Evidence: new rollup kind `funnel_source` (`src/platform/reporting/source.ts`, definition version 1, dimension `source_category`, declared events `inquiry.created`, `inquiry.linked`, `attendance.changed`, `inquiry.stage_changed`), registered with its impl; `GET /v1/reports/funnel-by-source`. Maturity: built as the cohort's age in months, which differs from PADR-052's "share still open" (05d 184); the share still open is the `open` column of the outcome report. Deviation from the plan text, on purpose: one answer holds BOTH views per row (`activity` and `cohort`, plus `captured`, `imported`, `maturity_months`, `rule_versions`), so there is no `?view=` parameter. Proof (`test/proofs/a6-reporting.test.ts` A6.9, 7 tests, on real Inquiry and Booking commands): the sum over sources equals `funnel_activity` for every month and at both Locations, a lead booked at another Location counts there, captured + imported is the whole, the cohort counts leads created in the month that booked/attended later (mutation: a cohort filter without the creation month fails), a referrer is not a source dimension, a stage change marks the cohort row so an inactivity close's rule version appears (mutation: dropping the event fails), a rebuild equals the event-built rows, two tenants. `test/reports-source-api.test.ts`, 6 tests (route over stored rows). The A6 restore test now accounts for the new kind. `isolation-auditor`: no isolation finding; the medium (inactivity close left the rule version stale) fixed with the event and a test. Named gaps: an Inquiry created near a month boundary and booked at a Location in another time zone leaves its old created-month key stale until the nightly rebuild (same shape as `funnel_activity`); a cell with no row yet is not shown as pending; `maturity_months` counts UTC calendar months; the null-source bucket is proven over seeded rows (the Inquiry module stores `unknown`, never null). Full suite: 240 files, 4029 tests green after the last fix.

## M7-08 Inquiry outcome report
Status: done 2026-11-29 (Claude Code, session 984bb413) · Depends on: M7-02 · Migration: no · Decisions: PADR-052, 038 (`05c` 86-110)
Steps: `GET /v1/reports/outcomes?from&to` over `readInquiryOutcomes`: open, won, lost; lost split by explicit, inactivity (with rule version) and automation, as the existing view holds them. Lost-reason categories and the automation workflow id and version are not in `rv_funnel_inquiry`; they move to M7-15 (reading the table directly would break PADR-034).
Acceptance: counts equal the Inquiry list for the same filters; rule version shown; `data_as_of`; no personal data; two-tenant isolation case; Location scope.
Reviewers: `isolation-auditor`.

Evidence: `GET /v1/reports/outcomes` over the new `readInquiryOutcomeRange` (the old one-month `readInquiryOutcomes` is a wrapper); `test/reports-outcomes-api.test.ts`, 9 tests: counts equal the live view, open + won + lost = total, lost by why, the rule version of automatic closes (a stored row), `data_as_of` the oldest among the viewer's own Locations (a hidden Location's older time does not show), pending marking, Location scope, 403/401/400, two tenants, no personal data. `isolation-auditor`: no high; the four lows were test strength and are closed. Named gaps: lost-reason categories and the automation workflow id/version are not in the view (M7-15); a cell never computed has no row (so it is absent, not pending). Full suite: 239 files, 4015 tests green.

## M7-09 Real sources and A6 on product code (A6 gaps e, h)
Status: done 2026-11-29 (Claude Code, session 984bb413) · Depends on: M7-07, M7-08 · Migration: no
Steps: tests that create Inquiries, referrers and attendance through the real commands (not stubs) and check funnel, source, referral and outcome numbers; invoice stays a stub (Q-018) and is named as such; record in PROOFS.md only what passes.
Acceptance: end-to-end numbers equal hand-counted values; marking attended and un-marking moves `attended`; an invoice moving between months moves `visit_month` revenue (hidden by the gate, checked at rollup level); a rebuild reproduces the same numbers. (`booked_month` is the link time and the view does not filter by booking state: "reschedule moves the month" and "cancel removes it" are NOT claimed here.)

Evidence: A6.10 in `test/proofs/a6-reporting.test.ts` (2 tests) builds one world of four leads on the real commands (`createContact`, `createInquiry`, `setReferrer`, `createBooking`, `linkAttendee`, `recordAttendance`) and checks a hand count on all four kinds (funnel, funnel by source with its cohort, referral counts new/existing, outcomes); attending one more visit moves `attended` by exactly one step in each kind; a full rebuild from the views gives the same rows with no business event and no dirty row. Together with A6.9 and `test/inquiry-reporting.test.ts` this closes A6 gap (h) for Inquiry, referrer, booking and attendance (one attendance date is set by SQL: the shared test clock is far past June); the invoice source stays a stub (Q-018). Gap (e) is NOT closed (corrected after the independent review of 2026-11-30): only Referrer and Location corrections are tested. The acceptance item "an invoice moving between months moves `visit_month` revenue" is covered only by the older invoice-stub test (A6.5). Not claimed: "un-marking attended" (the platform has no such operation), and "reschedule moves the booking's month" for the funnel (the view's booked month is the link time). `docs/status/PROOFS.md` A6 row updated.

## M7-10 Cache key with data watermark (key only)
Status: done 2026-11-29 (Claude Code, session 984bb413) · Depends on: M7-08 · Migration: no · Decisions: PADR-052 (`05d` 217)
Steps (built for the four stored-rollup reports: funnel, referrals, outcomes, funnel by source; the live reports and the drill-down carry no validator): one helper builds the report cache key through `src/platform/cache` (tenant + effective scope hash + filters + definition version + data watermark); used by every report route as the ETag / `Cache-Control: private` validator input. No cache store is built (owner item 4); the gap is named in PROOFS.md.
Acceptance: the key changes after a recompute, a permission change or a scope change; two viewers with different scopes never get the same key; no personal data in keys; a repeated unchanged read gives the same key and a conditional request answers 304.

Evidence: `src/platform/reporting/etag.ts` builds the key with the one cache-key helper (`reportCacheKey`: tenant, the viewer's effective scope, filters, definition versions, data watermark = latest recompute time + row count + waiting recomputes, plus a frozen month's close and its adjustment lines for the referral report) and the strong ETag from its hash; the funnel, outcome, funnel-by-source and referral routes answer 304 to a matching `If-None-Match` (checked only AFTER the permission check, so a caller who may not read gets 403/401, never a 304). `test/reports-etag-api.test.ts`, 25 tests: same data gives the same ETag (and a viewer with the same rights shares it), a recompute, a waiting recompute, another range, the revenue switch and closing a referral month change it, another scope or tenant never matches, nothing readable is in the header; mutation: a constant watermark fails. The cache store itself does not exist (owner item 4): the gap is named here. `Cache-Control` stays `private, no-store`.

Audit (isolation-auditor): no high. Two mediums fixed: the watermark now covers only the Locations the viewer may see (and only the definition versions the report reads), so a hidden Location recomputing never moves a scoped viewer's validator (test per report; mutation: dropping the filter fails all four); the funnel-by-source key carries the current month, because  depends on it (test across a month boundary). Left as named lows: a max-plus-count watermark can miss a change in rare ties (a stronger hash of the visible rows is possible); the ETag header is also set on a request that later errors.

## M7-11 Workflow run analytics read
Status: done 2026-11-29 (Claude Code, session 984bb413) · Depends on: M7-02 and the M6 run-fact view (000041 is in `main`) · Migration: no · Decisions: PADR-052 (`05d` 227-230)
Steps: `GET /v1/reports/workflows?from&to`: runs by workflow and version, state, reason, origin, chain depth, from `rv_workflow_run_fact`. Staff-activity counts by origin (messages, stage changes, tasks) are not in this view: they belong to M7-15. Retention: the owner decided on 2026-11-29 (M6 item 18b) that run facts are kept 13 months and per-step history 90 days, so the answer carries `retained_from` (13 months back); steps dropped and actions by type are not in the view.
Acceptance: counts equal the run table for the same filter; needs `reports.view` and `workflows.view`; ids and codes only; two-tenant isolation case.
Reviewers: `isolation-auditor`.

Evidence: `readWorkflowRuns` (`src/platform/reporting/workflows.ts`) and `GET /v1/reports/workflows`; live read of the published view under a 10 s limit (local to the request transaction), at most 1000 groups (later months are cut, `truncated` says so), ids and codes only, tenant-wide `reports.view` AND `workflows.view` (a Location-scoped `reports.view` is refused). `test/reports-workflows-api.test.ts`, 7 tests: grouping, counts equal the table counted directly, month filter, `retained_from`, no record ids, both permissions, bad ranges including over 36 months, the cap, two tenants. `isolation-auditor`: no isolation finding; the medium about retention fixed (13 months, not 90 days). Open and named: `workflow_run` has no index on `created_at`, so each read scans the tenant's runs (a slow read is cancelled at 10 s); the index belongs in the next migration slot (M7-15, with the M6 session's 000042) and is a measured-trigger item; a cancelled statement is not yet mapped to its own problem; `reason` is a code by convention only (a check belongs in the 000042 slice).

## M7-12 (moved) Custom-field breakdowns
Status: blocked, moved into M7-15: PADR-034's Stage 04 note needs a published custom-field read view (raw JSONB is never exposed; only the derived `field_value_index` exists). When built: one breakdown per user at a time, 10 s limit, filterable fields only, retired options under their own labels, archived fields still reportable, cached under the PADR-052 key.

## M7-13 Reports screens 1: shell, funnel, "data as of", drill-down
Status: todo · Depends on: M7-02, M7-03, M7-07 · Migration: no · UI
Steps: `/reports` screen (lazy), funnel by month and Location with the source view, cohort toggle, `data as of` line, drill-down side sheet using the normal list; revenue never rendered without the field; states and i18n; screenshots in three modes.
Acceptance: Playwright tests with mocked API for loading, empty, error, partial (some Locations hidden); no revenue column when absent; keyboard path; `ui-reviewer` has no open high or medium.

## M7-14 Reports screens 2: referral report, queues, outcomes, workflows
Status: todo · Depends on: M7-04, M7-06, M7-08, M7-11, M7-13 · Migration: no · UI
Acceptance: same standards as M7-13; closing a month asks for confirmation and shows the adjustment lines; queues link to their lists.

## M7-15 (migration-bound) Published views for origin, attribution, lost reasons, custom fields and the version switch
Status: blocked on a free migration slot (after M6's 000042 is committed; the M6 session owns `current.sql`) · Migration: yes
Scope: `rv_activity_origin` (user / integration / automation counts of messages, stage changes, tasks); `rv_inquiry_attribution` (ad, ad set, campaign, form ids; never `ctwa_clid` or `meta_lead_id`); lost-reason category and automation workflow id/version columns appended to `rv_funnel_inquiry`; a published custom-field read view for breakdowns (M7-12 rules); a "version complete" marker so old-version rows are served until the new version is complete (PADR-052; A6 gap d); run-fact retention of 13 months. Each keeps the contract of existing views (CI check). Names for ads come from Meta at read time (simulator), none stored.

## M7-16 (migration-bound) Link-method split, unattributed row and lifetime value, hidden
Status: blocked on a migration slot and Q-018 · Migration: yes — link method on `rv_inquiry_attendee` / `rv_invoice_visit`, a Contact-level invoice view · Decisions: PADR-018, 052 (`05d` 187-198)
Acceptance: unattributed revenue is its own row; LTV by first-touch source and acquisition month with age in months, never mixed with funnel; all of it behind the M7-02 gate.

## M7-17 A6 re-run and exit verification
Status: todo · Depends on: M7-02 to M7-14 (M7-15, M7-16 named open if still blocked) · Migration: no
Steps: re-run A6 five times; `independent-reviewer`; update PROOFS.md A6 row with what changed; `docs/status/M7-CLOSE.md` (readiness, gaps, owner list); `/stage-close M7`.
Acceptance: every dashboard shows "data as of"; revenue omitted without `revenue.view` on every path (test per route); A6 criteria listed pass or open by name. A6 is not called PASS while M7-15/16 or the live finance proofs are open.

---

## Plan review (2026-11-29)

`plan-approver`: CHANGES, 13 items, all applied: header no longer claims owner sign-off (1); version switch rewritten to the PADR-052 rule and moved to M7-15 (2); the revenue flag removed, Q-018 is an open owner item and revenue stays hidden behind a platform switch (3); custom-field breakdowns, lost-reason categories and run-fact retention moved to M7-15 (4, 5, 9); M7-07 criteria that could not happen dropped (6); M7-09 reworded to what the data has (7); M7-10 limited to the key (8); pending-recompute marking added to M7-02 (10); revenue per referrer recorded as deferred and Idempotency-Key replay added (11); dependencies fixed (12); isolation cases and reviewers added, membership lookup reuse and the held-count rule written (13). Open for the owner: Q-018, the Analytics own-words check, the cache store question.
